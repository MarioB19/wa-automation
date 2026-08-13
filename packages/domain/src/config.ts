export const MINUTE_MS = 60_000;
export const HOUR_MS = 60 * MINUTE_MS;

export const FLOW_TIMING = {
  paymentDelayMs: 30 * MINUTE_MS,
  remarketing1DelayMs: 2 * HOUR_MS,
  remarketing2DelayMs: 23 * HOUR_MS,
} as const;

export const RECEIPT_RULES = {
  approvalConfidence: 0.8,
  currency: "MXN" as const,
  expectedCoreAmount: 97,
} as const;

export function newConversation(
  id: string,
  paymentProfileId = "costura-test",
): import("./types.js").Conversation {
  return {
    id,
    state: "NEW",
    product: "costura",
    paymentProfileId,
    processedInputIds: [],
    receivedReceiptHashes: [],
    committedAt: null,
    materialDeliveredAt: null,
    paymentInstructionsSentAt: null,
    receiptApprovedAt: null,
    reconciledAt: null,
    declaredAmount: null,
    reconciledAmount: null,
    lastEventAt: null,
  };
}
