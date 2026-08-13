import { randomUUID } from "node:crypto";
import {
  transition,
  validateReceiptAnalysis,
  type Conversation,
  type DomainEffect,
  type DomainInput,
  type InboundIntent,
  type ReceiptAnalysis,
  type TimerKind,
  type FlowTimingMs,
} from "../../../packages/domain/src/index.js";
import type { SessionManager } from "../../worker/src/session-manager.js";
import type { FlowAsset, FlowDefinition, InboundEnvelope } from "./types.js";
import { flowAi, OpenAIService, type AiProvider } from "./ai-service.js";
import { Store } from "./store.js";

export class Orchestrator {
  private timer: NodeJS.Timeout | null = null;
  private flushing = false;

  constructor(
    readonly store: Store,
    readonly session: SessionManager,
    private readonly notify: (type: string, payload: unknown) => void,
    readonly ai: AiProvider = new OpenAIService(),
  ) {
    session.onInbound((input) => this.handleInbound(input));
    session.setContactAuthorizer((contactRef) => this.store.isContactAllowed(contactRef));
    session.setMediaAuthorizer((contactRef) =>
      this.store.reserveReceiptMediaAttempt(
        contactRef,
        Number(process.env.RECEIPT_MEDIA_MAX_PER_CONTACT_HOUR ?? 4) || 4,
      ),
    );
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), 1_000);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async handleInbound(envelope: InboundEnvelope): Promise<void> {
    if (!this.store.isContactAllowed(envelope.contactRef)) {
      this.store.event("message.ignored_not_allowlisted", {
        contactMasked: this.store.privacy.mask(envelope.contactRef),
        providerMessageId: envelope.providerMessageId,
      });
      this.notify("message.ignored", { reason: "not_allowlisted" });
      return;
    }

    const recorded = this.store.recordInbound(envelope);
    this.notify("message.inbound", { conversationId: recorded.conversation.id });
    if (recorded.duplicate) return;

    const settings = this.store.getSettings();
    if (settings.operatingMode === "shadow" || recorded.conversation.humanControl) return;
    if (!recorded.conversation.flowId) {
      this.store.event("conversation.no_flow_match", {}, recorded.conversation.id);
      return;
    }

    const conversation = this.store.getConversation(recorded.conversation.id);
    if (!conversation) return;

    if (conversation.domain.state === "NEW") {
      await this.applyInput(conversation.id, {
        id: `${envelope.providerMessageId}:start`,
        type: "conversation_started",
        at: envelope.at,
      });
      return;
    }

    if (
      (envelope.type === "image" || envelope.type === "document") &&
      isReceiptEligible(conversation.domain.state)
    ) {
      if (!envelope.mediaSha256 || !envelope.mediaPath) {
        this.store.event(
          "receipt.media_unavailable",
          { providerMessageId: envelope.providerMessageId },
          conversation.id,
        );
        this.notify("receipt.media_error", { conversationId: conversation.id });
        return;
      }
      await this.applyInput(conversation.id, {
        id: `${envelope.providerMessageId}:receipt`,
        type: "inbound_receipt",
        at: envelope.at,
        providerMessageId: envelope.providerMessageId,
        mediaSha256: envelope.mediaSha256,
      });
      return;
    }

    if (!conversationFlow(this.store, conversation)) return;
    const classified = await this.classifyInboundText(
      conversation,
      envelope.body,
    );
    const input: DomainInput = {
      id: `${envelope.providerMessageId}:text`,
      type: "inbound_text",
      at: envelope.at,
      intent: classified.intent,
      ...(classified.sellerReply ? { sellerReply: classified.sellerReply } : {}),
    };
    await this.applyInput(conversation.id, input);
  }

  async applyInput(conversationId: string, input: DomainInput): Promise<void> {
    const record = this.store.getConversation(conversationId);
    if (!record) throw new Error("Conversation not found");
    const flow = conversationFlow(this.store, record);
    const output = transition(record.domain, input, flow ? flowTiming(flow) : undefined);
    if (output.duplicate) return;
    this.store.updateConversationDomain(conversationId, output.conversation);
    this.store.event(
      `domain.${input.type}`,
      { from: record.domain.state, to: output.conversation.state },
      conversationId,
    );
    for (const effect of output.effects) {
      await this.materializeEffect(conversationId, effect);
    }
    this.notify("conversation.updated", { conversationId, state: output.conversation.state });
    await this.flushApproved();
  }

  async approveOutbox(id: string): Promise<void> {
    const outbox = this.store.getOutbox(id);
    if (!outbox || outbox.status !== "draft") throw new Error("Draft not found");
    this.store.updateOutboxStatus(id, "approved");
    this.notify("outbox.updated", { id, status: "approved" });
    await this.flushApproved();
  }

  cancelOutbox(id: string): void {
    const outbox = this.store.getOutbox(id);
    if (!outbox || !["draft", "approved"].includes(outbox.status)) {
      throw new Error("Cancelable outbox item not found");
    }
    this.store.updateOutboxStatus(id, "cancelled");
    this.notify("outbox.updated", { id, status: "cancelled" });
  }

  async createManualMessage(conversationId: string, body: string): Promise<string> {
    const record = this.store.getConversation(conversationId);
    if (!record) throw new Error("Conversation not found");
    if (!record.humanControl) throw new Error("Take human control before sending manually");
    const id = this.store.addOutbox(
      conversationId,
      "text",
      { body: body.trim(), label: "Respuesta manual" },
      `${conversationId}:manual:${randomUUID()}`,
    );
    if (!id) throw new Error("Unable to create manual message");
    this.notify("outbox.created", { id, conversationId });
    return id;
  }

  async injectTestInbound(input: Omit<InboundEnvelope, "providerMessageId" | "at">): Promise<void> {
    await this.session.injectInbound({
      ...input,
      providerMessageId: `sim-${randomUUID()}`,
      at: Date.now(),
    });
  }

  private async tick(): Promise<void> {
    for (const job of this.store.dueJobs()) {
      try {
        await this.applyInput(job.conversationId, {
          id: `job:${job.id}`,
          type: "timer_fired",
          at: job.runAt,
          timer: job.type as TimerKind,
        });
        this.store.completeJob(job.id);
      } catch (error) {
        this.store.event("job.failed", { id: job.id, error: safeError(error) }, job.conversationId);
      }
    }
    await this.flushApproved();
  }

  private async materializeEffect(conversationId: string, effect: DomainEffect): Promise<void> {
    const conversation = this.store.getConversation(conversationId);
    if (!conversation?.flowId) return;
    const flow = conversationFlow(this.store, conversation);
    if (!flow) return;

    switch (effect.type) {
      case "send_copy": {
        const body = effect.body ?? resolveCopy(flow, effect.copyId);
        this.queue(conversationId, "text", { body, label: effect.copyId }, effect.dedupeKey);
        break;
      }
      case "send_asset": {
        const asset = allAssets(flow).find((item) => item.id === effect.assetId);
        this.queue(
          conversationId,
          "media",
          asset
            ? { asset, missing: !asset.path }
            : { asset: null, missing: true, label: effect.assetId },
          effect.dedupeKey,
        );
        break;
      }
      case "send_media_bundle":
        this.queue(
          conversationId,
          "bundle",
          {
            label: "Entrega principal 5/5",
            assets: flow.assets.deliveryBundle,
            expectedCount: effect.expectedCount,
            missing: flow.assets.deliveryBundle.filter((asset) => !asset.path).length,
          },
          effect.dedupeKey,
        );
        break;
      case "send_payment_instructions":
        this.queue(
          conversationId,
          "payment_instructions",
          {
            bodyTemplate: flow.copy.paymentInstructions,
            label: "Instrucciones bancarias",
            containsSecretPlaceholders: /{{[A-Z0-9_]+}}/.test(flow.copy.paymentInstructions),
          },
          effect.dedupeKey,
        );
        break;
      case "schedule_timer":
        this.store.scheduleJob(
          conversationId,
          effect.timer,
          effect.runAt,
          effect.dedupeKey,
        );
        break;
      case "cancel_all_timers":
        this.store.cancelConversationJobs(conversationId, effect.reason);
        break;
      case "analyze_receipt":
        await this.analyzeReceipt(conversationId, flow, effect);
        break;
      case "request_human_review":
        this.store.setHumanControl(conversationId, true);
        break;
    }
  }

  private queue(
    conversationId: string,
    kind: string,
    payload: unknown,
    dedupeKey: string,
  ): void {
    const id = this.store.addOutbox(conversationId, kind, payload, dedupeKey);
    if (!id) return;
    const settings = this.store.getSettings();
    if (
      settings.operatingMode === "closed_loop" &&
      settings.outboxMode === "automatic" &&
      !settings.globalKillSwitch
    ) {
      this.store.updateOutboxStatus(id, "approved");
    }
    this.notify("outbox.created", { id, conversationId, kind });
  }

  private async flushApproved(): Promise<void> {
    if (this.flushing) return;
    const settings = this.store.getSettings();
    if (settings.globalKillSwitch || settings.operatingMode !== "closed_loop") return;
    if (this.session.getSnapshot().status !== "ready") return;
    this.flushing = true;
    try {
      const approved = (this.store.listOutbox("approved") as any[]).filter(
        (item) => item.scheduledAt <= Date.now(),
      );
      for (const item of approved) {
        await this.sendOutbox(item.id);
      }
    } finally {
      this.flushing = false;
    }
  }

  private async classifyInboundText(
    conversation: NonNullable<ReturnType<Store["getConversation"]>>,
    body: string,
  ): Promise<{ intent: InboundIntent; sellerReply?: string }> {
    const deterministic = classifyText(body, conversation.domain.state);
    if (deterministic.intent !== "product_question" || !conversation.flowId) {
      return deterministic;
    }
    const hourlyLimit = Math.max(
      1,
      Math.min(50, Number(process.env.AI_MAX_SELLER_CALLS_PER_CONTACT_HOUR ?? 8) || 8),
    );
    if (
      this.store.countRecentEvents(
        conversation.id,
        "ai.seller.started",
        Date.now() - 60 * 60 * 1_000,
      ) >= hourlyLimit
    ) {
      this.store.event("seller.ai_rate_limited", { hourlyLimit }, conversation.id);
      return fallbackSellerReply(conversation.domain.state);
    }
    const flow = conversationFlow(this.store, conversation);
    if (!flow) return fallbackSellerReply(conversation.domain.state);
    const config = flowAi(flow);
    if (!config.sellerEnabled || !this.ai.status().configured) {
      return fallbackSellerReply(conversation.domain.state);
    }

    const startedAt = Date.now();
    this.store.event(
      "ai.seller.started",
      { model: config.sellerModel },
      conversation.id,
    );
    try {
      const history = this.store.getRecentMessages(conversation.id, 10);
      const decision = await this.ai.answerSeller({
        flow,
        state: conversation.domain.state,
        message: body,
        history: history.slice(0, -1),
      });
      this.store.event(
        "ai.seller.completed",
        {
          model: config.sellerModel,
          classification: decision.classification,
          durationMs: Date.now() - startedAt,
        },
        conversation.id,
      );
      if (decision.classification === "negative") return { intent: "negative" };
      if (decision.classification === "needs_human" || !decision.reply) {
        return { intent: "needs_human" };
      }
      return { intent: decision.classification, sellerReply: decision.reply };
    } catch (error) {
      this.store.event(
        "ai.seller.failed",
        { error: safeError(error), durationMs: Date.now() - startedAt },
        conversation.id,
      );
      return fallbackSellerReply(conversation.domain.state);
    }
  }

  private async analyzeReceipt(
    conversationId: string,
    flow: FlowDefinition,
    effect: Extract<DomainEffect, { type: "analyze_receipt" }>,
  ): Promise<void> {
    const media = this.store.getInboundMedia(effect.providerMessageId);
    const config = flowAi(flow);
    const hourlyLimit = Math.max(
      1,
      Math.min(20, Number(process.env.AI_MAX_RECEIPT_CALLS_PER_CONTACT_HOUR ?? 4) || 4),
    );
    if (
      this.store.countRecentEvents(
        conversationId,
        "receipt.ai_started",
        Date.now() - 60 * 60 * 1_000,
      ) >= hourlyLimit
    ) {
      this.store.event("receipt.ai_rate_limited", { hourlyLimit }, conversationId);
      await this.applyReceiptDecision(
        conversationId,
        effect,
        emptyReceipt("receipt_ai_rate_limited"),
        "human_review",
      );
      return;
    }
    this.store.event(
      "receipt.ai_started",
      { mediaSha256: effect.mediaSha256, model: config.receiptModel },
      conversationId,
    );

    if (!media || !config.receiptEnabled || !this.ai.status().configured) {
      const reason = !media
        ? "receipt_media_unavailable"
        : !config.receiptEnabled
          ? "receipt_ai_disabled"
          : "openai_not_configured";
      this.store.event("receipt.ai_unavailable", { reason }, conversationId);
      await this.applyReceiptDecision(conversationId, effect, emptyReceipt(reason), "human_review");
      return;
    }

    const startedAt = Date.now();
    try {
      const analysis = await this.ai.analyzeReceipt({
        flow,
        path: media.path,
        mimeType: media.mimeType,
      });
      const expectedDestinationLast4 = (process.env.PAYMENT_DESTINATION_LAST4 ?? "")
        .split(",")
        .map((value) => value.trim())
        .filter(Boolean);
      const validation = validateReceiptAnalysis(analysis, {
        mediaSha256: effect.mediaSha256,
        priorApprovedHashes: this.store.getApprovedReceiptHashes(),
        approvalConfidence: flow.receipt.approvalConfidence,
        ...(expectedDestinationLast4.length > 0 ? { expectedDestinationLast4 } : {}),
      });
      this.store.event(
        "receipt.ai_completed",
        {
          model: config.receiptModel,
          decision: validation.decision,
          confidence: analysis.confidence,
          amount: analysis.amount,
          durationMs: Date.now() - startedAt,
          reasons: validation.reasons,
        },
        conversationId,
      );
      await this.applyReceiptDecision(conversationId, effect, analysis, validation.decision);
    } catch (error) {
      this.store.event(
        "receipt.ai_failed",
        { error: safeError(error), durationMs: Date.now() - startedAt },
        conversationId,
      );
      await this.applyReceiptDecision(
        conversationId,
        effect,
        emptyReceipt("receipt_ai_error"),
        "human_review",
      );
    }
  }

  private async applyReceiptDecision(
    conversationId: string,
    effect: Extract<DomainEffect, { type: "analyze_receipt" }>,
    analysis: ReceiptAnalysis,
    decision: "approved" | "retry" | "human_review",
  ): Promise<void> {
    await this.applyInput(conversationId, {
      id: `${effect.dedupeKey}:result`,
      type: "receipt_analyzed",
      at: Date.now(),
      mediaSha256: effect.mediaSha256,
      analysis,
      decision,
    });
  }

  private async sendOutbox(id: string): Promise<void> {
    const item = this.store.getOutbox(id);
    if (!item || item.status !== "approved") return;
    const conversation = this.store.getConversation(item.conversation_id);
    if (!conversation || conversation.humanControl && item.kind !== "text") return;
    const contactRef = this.store.getContactRefFromConversation(item.conversation_id);
    if (!contactRef) throw new Error("Contact unavailable");
    const payload = item.payload as any;

    try {
      if (item.kind === "text") {
        await this.session.sendText(contactRef, payload.body);
        this.store.appendMessage(item.conversation_id, "outbound", "text", payload.body, "sent");
      } else if (item.kind === "payment_instructions") {
        const body = renderSecretTemplate(payload.bodyTemplate);
        await this.session.sendText(contactRef, body);
        this.store.appendMessage(
          item.conversation_id,
          "outbound",
          "text",
          redactSecretTemplate(payload.bodyTemplate),
          "sent",
        );
      } else if (item.kind === "media") {
        const asset = payload.asset as FlowAsset | null;
        if (!asset?.path) throw new Error("Asset path is not configured");
        await this.session.sendMedia(contactRef, asset.path, asset.filename ?? asset.label);
        this.store.appendMessage(item.conversation_id, "outbound", asset.kind, asset.label, "sent");
      } else if (item.kind === "bundle") {
        const assets = payload.assets as FlowAsset[];
        if (assets.length !== payload.expectedCount || assets.some((asset) => !asset.path)) {
          throw new Error(`Delivery bundle must contain ${payload.expectedCount} configured assets`);
        }
        for (const asset of assets) {
          await this.session.sendMedia(contactRef, asset.path, asset.filename ?? asset.label);
          this.store.appendMessage(item.conversation_id, "outbound", asset.kind, asset.label, "sent");
        }
      }
      this.store.updateOutboxStatus(id, "sent");
      this.notify("outbox.updated", { id, status: "sent" });

      if (item.kind === "bundle") {
        await this.applyInput(item.conversation_id, {
          id: `${item.dedupe_key}:sent`,
          type: "delivery_completed",
          at: Date.now(),
          deliveredCount: payload.expectedCount,
        });
      } else if (item.kind === "payment_instructions") {
        await this.applyInput(item.conversation_id, {
          id: `${item.dedupe_key}:sent`,
          type: "payment_instructions_sent",
          at: Date.now(),
        });
      }
    } catch (error) {
      this.store.updateOutboxStatus(id, "failed", safeError(error));
      this.notify("outbox.updated", { id, status: "failed" });
    }
  }
}

function classifyText(body: string, state: Conversation["state"]): {
  intent: InboundIntent;
  sellerReply?: string;
} {
  const text = body.trim().toLocaleLowerCase("es-MX");
  if (/\b(alto|stop|baja|cancelar|no me escribas|ya no)\b/.test(text)) return { intent: "opt_out" };
  if (/\b(no gracias|no me interesa|rechazo)\b/.test(text)) return { intent: "negative" };
  if (/\b(humano|persona|asesor|asesora)\b/.test(text)) return { intent: "needs_human" };
  const affirmative = /^(sí|si|claro|ok|va|acepto|quiero)(\b|,|!)/.test(text);
  if (state === "AWAITING_PROFILE_ANSWER") return { intent: "reply" };
  if (state === "AWAITING_PITCH_CONFIRMATION") {
    return affirmative
      ? { intent: "affirmative" }
      : { intent: "product_question" };
  }
  if (state === "AWAITING_COMMITMENT") {
    return affirmative || /quiero los moldes|acepto el acuerdo/.test(text)
      ? { intent: "accept_agreement" }
      : { intent: "product_question" };
  }
  return { intent: "unknown" };
}

function fallbackSellerReply(state: Conversation["state"]): {
  intent: InboundIntent;
  sellerReply: string;
} {
  return {
    intent: "product_question",
    sellerReply:
      state === "AWAITING_COMMITMENT"
        ? "Te respondo con gusto. Para entregar el material necesito que confirmes explícitamente si aceptas el acuerdo."
        : "Te ayudo con esa duda. Cuando estés lista, dime si quieres que te explique el acuerdo.",
  };
}

function emptyReceipt(reason: string): ReceiptAnalysis {
  return {
    documentLikelyValid: false,
    amount: null,
    currency: null,
    date: null,
    originBank: null,
    recipient: null,
    destinationLast4: null,
    reference: null,
    statusSeen: "unknown",
    confidence: 0,
    reasons: [reason],
  };
}

function resolveCopy(
  flow: FlowDefinition,
  copyId: Extract<DomainEffect, { type: "send_copy" }>["copyId"],
): string {
  const map: Record<typeof copyId, string> = {
    gate_1: flow.copy.gate1,
    gate_2: flow.copy.gate2,
    gate_3: flow.copy.gate3,
    seller_reply: "",
    remarketing_1: flow.copy.remarketing1,
    remarketing_2: flow.copy.remarketing2,
    receipt_retry: flow.copy.receiptRetry,
    receipt_conflict: flow.copy.receiptConflict,
    post_receipt_success: flow.copy.postReceiptSuccess,
  };
  return map[copyId];
}

function allAssets(flow: FlowDefinition): FlowAsset[] {
  return [...flow.assets.afterGate1, ...flow.assets.afterGate2, ...flow.assets.deliveryBundle, ...flow.assets.postReceipt];
}

function isReceiptEligible(state: Conversation["state"]): boolean {
  return [
    "PAYMENT_INSTRUCTIONS_SENT",
    "REMARKETING_1_SENT",
    "CLOSED_UNPAID",
    "AWAITING_RECEIPT_RETRY",
  ].includes(state);
}

function renderSecretTemplate(template: string): string {
  return template.replace(/{{([A-Z0-9_]+)}}/g, (_full, name: string) => {
    const value = process.env[`PAYMENT_${name}`];
    if (!value) throw new Error(`Missing PAYMENT_${name}`);
    return value;
  });
}

function redactSecretTemplate(template: string): string {
  return template.replace(/{{([A-Z0-9_]+)}}/g, "••••");
}

function safeError(error: unknown): string {
  return error instanceof Error ? error.message.slice(0, 500) : String(error).slice(0, 500);
}

function flowTiming(flow: FlowDefinition): FlowTimingMs {
  return {
    paymentDelayMs: Math.max(0, flow.timing.paymentDelayMinutes) * 60 * 1_000,
    remarketing1DelayMs: Math.max(0, flow.timing.remarketing1Hours) * 60 * 60 * 1_000,
    remarketing2DelayMs: Math.max(0, flow.timing.remarketing2Hours) * 60 * 60 * 1_000,
  };
}

function conversationFlow(
  store: Store,
  conversation: NonNullable<ReturnType<Store["getConversation"]>>,
): FlowDefinition | undefined {
  if (!conversation.flowId) return undefined;
  return conversation.flowVersion
    ? store.getFlowVersion(conversation.flowId, conversation.flowVersion)?.definition
    : store.getFlow(conversation.flowId, "active")?.definition;
}
