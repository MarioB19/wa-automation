import {
  newConversation,
  transition,
  validateReceiptAnalysis,
  type Conversation,
  type DomainEffect,
  type DomainInput,
  type InboundIntent,
  type ReceiptAnalysis,
} from "../../domain/src/index.js";
import { COSTURA_ASSETS, COSTURA_COPY } from "../../flow-costura/src/index.js";
import {
  FakePaymentInstructionsProvider,
  SimulatorProvider,
} from "../../messaging/src/index.js";
import { VirtualClock } from "./virtual-clock.js";

export class PocHarness {
  readonly clock: VirtualClock;
  readonly messaging = new SimulatorProvider();
  readonly paymentInstructions = new FakePaymentInstructionsProvider();
  readonly humanReviewReasons: string[] = [];
  readonly analyzedReceiptHashes: string[] = [];
  readonly effectLog: DomainEffect[] = [];
  conversation: Conversation;

  private readonly allowlist: Set<string>;
  private readonly executedEffects = new Set<string>();
  private readonly approvedReceiptHashes = new Set<string>();
  private sequence = 0;

  constructor(options?: {
    now?: number;
    conversationId?: string;
    allowlist?: string[];
  }) {
    this.clock = new VirtualClock(options?.now ?? 0);
    this.conversation = newConversation(options?.conversationId ?? "conv-test");
    this.allowlist = new Set(options?.allowlist ?? ["qa-1"]);
  }

  async boot(): Promise<void> {
    await this.messaging.start();
  }

  async startFor(contactRef = "qa-1", inputId?: string): Promise<boolean> {
    if (!this.allowlist.has(contactRef)) {
      return false;
    }
    await this.dispatch({
      id: inputId ?? this.id("start"),
      type: "conversation_started",
      at: this.clock.now,
    });
    return true;
  }

  async text(
    intent: InboundIntent,
    options?: { inputId?: string; sellerReply?: string },
  ): Promise<void> {
    const base = {
      id: options?.inputId ?? this.id("text"),
      type: "inbound_text" as const,
      at: this.clock.now,
      intent,
    };
    const input: DomainInput =
      options?.sellerReply === undefined
        ? base
        : { ...base, sellerReply: options.sellerReply };
    await this.dispatch(input);
  }

  async completeDelivery(deliveredCount = 5, inputId?: string): Promise<void> {
    await this.dispatch({
      id: inputId ?? this.id("delivery"),
      type: "delivery_completed",
      at: this.clock.now,
      deliveredCount,
    });
  }

  async submitReceipt(
    mediaSha256: string,
    options?: { inputId?: string; providerMessageId?: string },
  ): Promise<void> {
    await this.dispatch({
      id: options?.inputId ?? this.id("receipt"),
      type: "inbound_receipt",
      at: this.clock.now,
      providerMessageId: options?.providerMessageId ?? this.id("provider-media"),
      mediaSha256,
    });
  }

  async resolveReceipt(
    mediaSha256: string,
    analysis: ReceiptAnalysis,
    inputId?: string,
  ): Promise<void> {
    const validation = validateReceiptAnalysis(analysis, {
      mediaSha256,
      priorApprovedHashes: [...this.approvedReceiptHashes],
      expectedDestinationLast4: ["1111", "2222"],
    });
    await this.dispatch({
      id: inputId ?? this.id("analysis"),
      type: "receipt_analyzed",
      at: this.clock.now,
      mediaSha256,
      analysis,
      decision: validation.decision,
    });
    if (validation.decision === "approved") {
      this.approvedReceiptHashes.add(mediaSha256);
    }
  }

  async audit(
    result: "reconciled" | "rejected",
    reconciledAmount?: number,
  ): Promise<void> {
    const base = {
      id: this.id("audit"),
      type: "audit_completed" as const,
      at: this.clock.now,
      result,
    };
    const input: DomainInput =
      reconciledAmount === undefined ? base : { ...base, reconciledAmount };
    await this.dispatch(input);
  }

  async advanceBy(milliseconds: number): Promise<void> {
    const target = this.clock.now + milliseconds;
    for (;;) {
      const job = this.clock.popNextDue(target);
      if (job === null) {
        return;
      }
      await this.dispatch({
        id: `timer:${job.dedupeKey}`,
        type: "timer_fired",
        at: job.runAt,
        timer: job.timer,
      });
    }
  }

  async dispatch(input: DomainInput): Promise<void> {
    const output = transition(this.conversation, input);
    this.conversation = output.conversation;
    for (const effect of output.effects) {
      this.effectLog.push(effect);
      await this.execute(effect);
    }
  }

  private async execute(effect: DomainEffect): Promise<void> {
    if ("dedupeKey" in effect && this.executedEffects.has(effect.dedupeKey)) {
      return;
    }
    if ("dedupeKey" in effect) {
      this.executedEffects.add(effect.dedupeKey);
    }

    switch (effect.type) {
      case "send_copy": {
        const body =
          effect.body ??
          (effect.copyId === "seller_reply"
            ? "SELLER_REPLY"
            : COSTURA_COPY[effect.copyId]);
        await this.messaging.sendText({
          conversationId: this.conversation.id,
          body,
          dedupeKey: effect.dedupeKey,
        });
        break;
      }
      case "send_asset": {
        const assetId = assetFor(effect.assetId);
        await this.messaging.sendMedia({
          conversationId: this.conversation.id,
          assetId,
          dedupeKey: effect.dedupeKey,
        });
        break;
      }
      case "send_media_bundle":
        for (const [index, assetId] of COSTURA_ASSETS.deliveryBundle.entries()) {
          await this.messaging.sendMedia({
            conversationId: this.conversation.id,
            assetId,
            dedupeKey: `${effect.dedupeKey}:${index + 1}`,
          });
        }
        break;
      case "send_payment_instructions": {
        const instructions = await this.paymentInstructions.getInstructions(
          effect.paymentProfileId,
        );
        await this.messaging.sendText({
          conversationId: this.conversation.id,
          body: instructions.displayText,
          dedupeKey: effect.dedupeKey,
        });
        await this.dispatch({
          id: `${effect.dedupeKey}:sent`,
          type: "payment_instructions_sent",
          at: this.clock.now,
        });
        break;
      }
      case "schedule_timer":
        this.clock.schedule(effect);
        break;
      case "cancel_all_timers":
        this.clock.cancelAll();
        break;
      case "analyze_receipt":
        this.analyzedReceiptHashes.push(effect.mediaSha256);
        break;
      case "request_human_review":
        this.humanReviewReasons.push(effect.reason);
        break;
    }
  }

  private id(prefix: string): string {
    return `${prefix}-${++this.sequence}`;
  }
}

function assetFor(assetId: Extract<DomainEffect, { type: "send_asset" }>["assetId"]): string {
  switch (assetId) {
    case "audio_1":
      return COSTURA_ASSETS.audio1;
    case "mockup":
      return COSTURA_ASSETS.mockup;
    case "offer":
      return COSTURA_ASSETS.offer;
    case "audio_2":
      return COSTURA_ASSETS.audio2;
  }
}
