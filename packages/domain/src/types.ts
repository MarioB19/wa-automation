export type ConversationState =
  | "NEW"
  | "AWAITING_PROFILE_ANSWER"
  | "AWAITING_PITCH_CONFIRMATION"
  | "AWAITING_COMMITMENT"
  | "DELIVERY_QUEUED"
  | "MATERIAL_DELIVERED"
  | "PAYMENT_INSTRUCTIONS_QUEUED"
  | "PAYMENT_INSTRUCTIONS_SENT"
  | "REMARKETING_1_SENT"
  | "RECEIPT_UNDER_REVIEW"
  | "AWAITING_RECEIPT_RETRY"
  | "RECEIPT_APPROVED"
  | "RECONCILED"
  | "REJECTED_AFTER_AUDIT"
  | "CLOSED_UNPAID"
  | "OPTED_OUT"
  | "HUMAN_HANDOFF"
  | "REJECTED"
  | "SYSTEM_PAUSED";

export type InboundIntent =
  | "reply"
  | "affirmative"
  | "accept_agreement"
  | "product_question"
  | "payment_question"
  | "negative"
  | "opt_out"
  | "needs_human"
  | "unknown";

export type TimerKind =
  | "send_payment_instructions"
  | "send_remarketing_1"
  | "send_remarketing_2";

export type ReceiptDecision = "approved" | "retry" | "human_review";

export interface ReceiptAnalysis {
  documentLikelyValid: boolean;
  amount: number | null;
  currency: "MXN" | null;
  date: string | null;
  originBank: string | null;
  recipient: string | null;
  destinationLast4: string | null;
  reference: string | null;
  statusSeen: "completed" | "pending" | "unknown";
  confidence: number;
  reasons: string[];
}

export type DomainInput =
  | {
      id: string;
      type: "conversation_started";
      at: number;
    }
  | {
      id: string;
      type: "inbound_text";
      at: number;
      intent: InboundIntent;
      sellerReply?: string;
    }
  | {
      id: string;
      type: "inbound_receipt";
      at: number;
      providerMessageId: string;
      mediaSha256: string;
    }
  | {
      id: string;
      type: "delivery_completed";
      at: number;
      deliveredCount: number;
    }
  | {
      id: string;
      type: "payment_instructions_sent";
      at: number;
    }
  | {
      id: string;
      type: "timer_fired";
      at: number;
      timer: TimerKind;
    }
  | {
      id: string;
      type: "receipt_analyzed";
      at: number;
      mediaSha256: string;
      analysis: ReceiptAnalysis;
      decision: ReceiptDecision;
    }
  | {
      id: string;
      type: "audit_completed";
      at: number;
      result: "reconciled" | "rejected";
      reconciledAmount?: number;
    }
  | {
      id: string;
      type: "system_paused";
      at: number;
      reason: string;
    };

export type DomainEffect =
  | {
      type: "send_copy";
      copyId:
        | "gate_1"
        | "gate_2"
        | "gate_3"
        | "seller_reply"
        | "remarketing_1"
        | "remarketing_2"
        | "receipt_retry"
        | "receipt_conflict"
        | "post_receipt_success";
      body?: string;
      dedupeKey: string;
    }
  | {
      type: "send_asset";
      assetId: "audio_1" | "mockup" | "offer" | "audio_2";
      dedupeKey: string;
    }
  | {
      type: "send_media_bundle";
      bundleId: "costura_core_5";
      expectedCount: 5;
      dedupeKey: string;
    }
  | {
      type: "send_payment_instructions";
      paymentProfileId: string;
      dedupeKey: string;
    }
  | {
      type: "schedule_timer";
      timer: TimerKind;
      runAt: number;
      dedupeKey: string;
    }
  | {
      type: "cancel_all_timers";
      reason: string;
    }
  | {
      type: "analyze_receipt";
      providerMessageId: string;
      mediaSha256: string;
      dedupeKey: string;
    }
  | {
      type: "request_human_review";
      reason: string;
      dedupeKey: string;
    };

export interface Conversation {
  id: string;
  state: ConversationState;
  product: "costura";
  paymentProfileId: string;
  processedInputIds: string[];
  receivedReceiptHashes: string[];
  committedAt: number | null;
  materialDeliveredAt: number | null;
  paymentInstructionsSentAt: number | null;
  receiptApprovedAt: number | null;
  reconciledAt: number | null;
  declaredAmount: number | null;
  reconciledAmount: number | null;
  lastEventAt: number | null;
}

export interface TransitionResult {
  conversation: Conversation;
  effects: DomainEffect[];
  duplicate: boolean;
}
