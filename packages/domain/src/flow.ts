import { FLOW_TIMING } from "./config.js";
import type {
  Conversation,
  DomainEffect,
  DomainInput,
  InboundIntent,
  TransitionResult,
} from "./types.js";

export interface FlowTimingMs {
  paymentDelayMs: number;
  remarketing1DelayMs: number;
  remarketing2DelayMs: number;
}

const RECEIPT_ELIGIBLE_STATES = new Set<Conversation["state"]>([
  "PAYMENT_INSTRUCTIONS_SENT",
  "REMARKETING_1_SENT",
  "CLOSED_UNPAID",
  "AWAITING_RECEIPT_RETRY",
]);

export function transition(
  current: Conversation,
  input: DomainInput,
  timing: FlowTimingMs = FLOW_TIMING,
): TransitionResult {
  if (current.processedInputIds.includes(input.id)) {
    return { conversation: current, effects: [], duplicate: true };
  }

  const conversation: Conversation = {
    ...current,
    processedInputIds: [...current.processedInputIds, input.id],
    receivedReceiptHashes: [...current.receivedReceiptHashes],
    lastEventAt: input.at,
  };
  const effects: DomainEffect[] = [];

  if (input.type === "system_paused") {
    conversation.state = "SYSTEM_PAUSED";
    effects.push({ type: "cancel_all_timers", reason: input.reason });
    return result(conversation, effects);
  }

  if (input.type === "audit_completed") {
    return handleAudit(conversation, input, effects);
  }

  if (input.type === "inbound_receipt") {
    return handleReceiptInbound(conversation, input, effects);
  }

  if (isTerminal(conversation.state)) {
    return result(conversation, effects);
  }

  switch (input.type) {
    case "conversation_started":
      if (conversation.state === "NEW") {
        conversation.state = "AWAITING_PROFILE_ANSWER";
        effects.push(copy("gate_1", conversation.id));
      }
      break;

    case "inbound_text":
      handleInboundText(conversation, input.intent, input.sellerReply, input.at, effects);
      break;

    case "delivery_completed":
      if (conversation.state === "DELIVERY_QUEUED" && input.deliveredCount === 5) {
        conversation.state = "MATERIAL_DELIVERED";
        conversation.materialDeliveredAt = input.at;
        effects.push({
          type: "schedule_timer",
          timer: "send_payment_instructions",
          runAt: input.at + timing.paymentDelayMs,
          dedupeKey: `${conversation.id}:timer:payment-instructions`,
        });
      }
      break;

    case "payment_instructions_sent":
      if (conversation.state === "PAYMENT_INSTRUCTIONS_QUEUED") {
        conversation.state = "PAYMENT_INSTRUCTIONS_SENT";
        conversation.paymentInstructionsSentAt = input.at;
        effects.push(
          {
            type: "schedule_timer",
            timer: "send_remarketing_1",
            runAt: input.at + timing.remarketing1DelayMs,
            dedupeKey: `${conversation.id}:timer:remarketing-1`,
          },
          {
            type: "schedule_timer",
            timer: "send_remarketing_2",
            runAt: input.at + timing.remarketing2DelayMs,
            dedupeKey: `${conversation.id}:timer:remarketing-2`,
          },
        );
      }
      break;

    case "timer_fired":
      handleTimer(conversation, input.timer, input.at, effects);
      break;

    case "receipt_analyzed":
      handleReceiptAnalysis(conversation, input, effects);
      break;
  }

  return result(conversation, effects);
}

function handleInboundText(
  conversation: Conversation,
  intent: InboundIntent,
  sellerReply: string | undefined,
  at: number,
  effects: DomainEffect[],
): void {
  if (intent === "opt_out") {
    conversation.state = "OPTED_OUT";
    effects.push({ type: "cancel_all_timers", reason: "opt_out" });
    return;
  }

  if (intent === "negative") {
    conversation.state = "REJECTED";
    effects.push({ type: "cancel_all_timers", reason: "negative" });
    return;
  }

  if (intent === "needs_human" || (intent === "unknown" && sellerReply === undefined)) {
    conversation.state = "HUMAN_HANDOFF";
    effects.push({ type: "cancel_all_timers", reason: "human_handoff" });
    effects.push({
      type: "request_human_review",
      reason: "conversation_needs_human",
      dedupeKey: `${conversation.id}:human:conversation`,
    });
    return;
  }

  if (conversation.state === "AWAITING_PROFILE_ANSWER") {
    conversation.state = "AWAITING_PITCH_CONFIRMATION";
    effects.push(asset("audio_1", conversation.id));
    effects.push(asset("mockup", conversation.id));
    effects.push(copy("gate_2", conversation.id));
    return;
  }

  if (conversation.state === "AWAITING_PITCH_CONFIRMATION") {
    if (intent === "affirmative" || intent === "accept_agreement") {
      conversation.state = "AWAITING_COMMITMENT";
      effects.push(asset("offer", conversation.id));
      effects.push(asset("audio_2", conversation.id));
      effects.push(copy("gate_3", conversation.id));
      return;
    }
    pushSellerReply(conversation.id, sellerReply, at, effects);
    return;
  }

  if (conversation.state === "AWAITING_COMMITMENT") {
    if (intent === "affirmative" || intent === "accept_agreement") {
      conversation.state = "DELIVERY_QUEUED";
      conversation.committedAt = at;
      effects.push({
        type: "send_media_bundle",
        bundleId: "costura_core_5",
        expectedCount: 5,
        dedupeKey: `${conversation.id}:bundle:costura-core-5`,
      });
      return;
    }
    pushSellerReply(conversation.id, sellerReply, at, effects);
  }
}

function handleTimer(
  conversation: Conversation,
  timer: "send_payment_instructions" | "send_remarketing_1" | "send_remarketing_2",
  at: number,
  effects: DomainEffect[],
): void {
  if (timer === "send_payment_instructions" && conversation.state === "MATERIAL_DELIVERED") {
    conversation.state = "PAYMENT_INSTRUCTIONS_QUEUED";
    effects.push({
      type: "send_payment_instructions",
      paymentProfileId: conversation.paymentProfileId,
      dedupeKey: `${conversation.id}:payment-instructions`,
    });
    return;
  }

  if (timer === "send_remarketing_1" && conversation.state === "PAYMENT_INSTRUCTIONS_SENT") {
    conversation.state = "REMARKETING_1_SENT";
    effects.push(copy("remarketing_1", conversation.id));
    return;
  }

  if (
    timer === "send_remarketing_2" &&
    (conversation.state === "PAYMENT_INSTRUCTIONS_SENT" ||
      conversation.state === "REMARKETING_1_SENT")
  ) {
    conversation.state = "CLOSED_UNPAID";
    effects.push(copy("remarketing_2", conversation.id));
  }
}

function handleReceiptInbound(
  conversation: Conversation,
  input: Extract<DomainInput, { type: "inbound_receipt" }>,
  effects: DomainEffect[],
): TransitionResult {
  if (!RECEIPT_ELIGIBLE_STATES.has(conversation.state)) {
    return result(conversation, effects);
  }

  if (conversation.receivedReceiptHashes.includes(input.mediaSha256)) {
    conversation.state = "HUMAN_HANDOFF";
    effects.push({ type: "cancel_all_timers", reason: "duplicate_receipt" });
    effects.push({
      type: "request_human_review",
      reason: "duplicate_receipt_hash",
      dedupeKey: `${conversation.id}:human:duplicate:${input.mediaSha256}`,
    });
    return result(conversation, effects);
  }

  conversation.receivedReceiptHashes.push(input.mediaSha256);
  conversation.state = "RECEIPT_UNDER_REVIEW";
  effects.push({ type: "cancel_all_timers", reason: "receipt_received" });
  effects.push({
    type: "analyze_receipt",
    providerMessageId: input.providerMessageId,
    mediaSha256: input.mediaSha256,
    dedupeKey: `${conversation.id}:analyze:${input.mediaSha256}`,
  });
  return result(conversation, effects);
}

function handleReceiptAnalysis(
  conversation: Conversation,
  input: Extract<DomainInput, { type: "receipt_analyzed" }>,
  effects: DomainEffect[],
): void {
  if (
    conversation.state !== "RECEIPT_UNDER_REVIEW" ||
    !conversation.receivedReceiptHashes.includes(input.mediaSha256)
  ) {
    return;
  }

  if (input.decision === "approved") {
    conversation.state = "RECEIPT_APPROVED";
    conversation.receiptApprovedAt = input.at;
    conversation.declaredAmount = input.analysis.amount;
    effects.push(copy("post_receipt_success", conversation.id));
    return;
  }

  if (input.decision === "retry") {
    conversation.state = "AWAITING_RECEIPT_RETRY";
    effects.push(copy("receipt_retry", conversation.id));
    return;
  }

  conversation.state = "HUMAN_HANDOFF";
  effects.push(copy("receipt_conflict", conversation.id));
  effects.push({
    type: "request_human_review",
    reason: "receipt_conflict",
    dedupeKey: `${conversation.id}:human:receipt:${input.mediaSha256}`,
  });
}

function handleAudit(
  conversation: Conversation,
  input: Extract<DomainInput, { type: "audit_completed" }>,
  effects: DomainEffect[],
): TransitionResult {
  if (conversation.state !== "RECEIPT_APPROVED") {
    return result(conversation, effects);
  }

  if (input.result === "reconciled") {
    conversation.state = "RECONCILED";
    conversation.reconciledAt = input.at;
    conversation.reconciledAmount = input.reconciledAmount ?? conversation.declaredAmount;
  } else {
    conversation.state = "REJECTED_AFTER_AUDIT";
    effects.push({
      type: "request_human_review",
      reason: "receipt_rejected_after_audit",
      dedupeKey: `${conversation.id}:human:audit-rejected`,
    });
  }

  return result(conversation, effects);
}

function pushSellerReply(
  conversationId: string,
  sellerReply: string | undefined,
  at: number,
  effects: DomainEffect[],
): void {
  if (sellerReply !== undefined) {
    effects.push({
      type: "send_copy",
      copyId: "seller_reply",
      body: sellerReply,
      dedupeKey: `${conversationId}:seller:${at}`,
    });
  }
}

function copy(
  copyId: Extract<DomainEffect, { type: "send_copy" }>["copyId"],
  conversationId: string,
): Extract<DomainEffect, { type: "send_copy" }> {
  return {
    type: "send_copy",
    copyId,
    dedupeKey: `${conversationId}:copy:${copyId}`,
  };
}

function asset(
  assetId: Extract<DomainEffect, { type: "send_asset" }>["assetId"],
  conversationId: string,
): Extract<DomainEffect, { type: "send_asset" }> {
  return {
    type: "send_asset",
    assetId,
    dedupeKey: `${conversationId}:asset:${assetId}`,
  };
}

function result(
  conversation: Conversation,
  effects: DomainEffect[],
): TransitionResult {
  return { conversation, effects, duplicate: false };
}

function isTerminal(state: Conversation["state"]): boolean {
  return (
    state === "RECONCILED" ||
    state === "REJECTED_AFTER_AUDIT" ||
    state === "OPTED_OUT" ||
    state === "HUMAN_HANDOFF" ||
    state === "REJECTED" ||
    state === "SYSTEM_PAUSED"
  );
}
