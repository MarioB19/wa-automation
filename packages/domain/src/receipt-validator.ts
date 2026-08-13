import { RECEIPT_RULES } from "./config.js";
import type { ReceiptAnalysis, ReceiptDecision } from "./types.js";

export interface ReceiptValidationContext {
  mediaSha256: string;
  priorApprovedHashes: readonly string[];
  expectedDestinationLast4?: readonly string[];
  approvalConfidence?: number;
}

export interface ReceiptValidationResult {
  decision: ReceiptDecision;
  reasons: string[];
  amountVariance: number | null;
}

export function validateReceiptAnalysis(
  analysis: ReceiptAnalysis,
  context: ReceiptValidationContext,
): ReceiptValidationResult {
  const threshold = context.approvalConfidence ?? RECEIPT_RULES.approvalConfidence;
  const reasons = [...analysis.reasons];

  if (context.priorApprovedHashes.includes(context.mediaSha256)) {
    return {
      decision: "human_review",
      reasons: [...reasons, "duplicate_media_hash"],
      amountVariance: variance(analysis.amount),
    };
  }

  if (
    analysis.destinationLast4 !== null &&
    context.expectedDestinationLast4 !== undefined &&
    context.expectedDestinationLast4.length > 0 &&
    !context.expectedDestinationLast4.includes(analysis.destinationLast4)
  ) {
    return {
      decision: "human_review",
      reasons: [...reasons, "destination_mismatch"],
      amountVariance: variance(analysis.amount),
    };
  }

  if (!analysis.documentLikelyValid || analysis.amount === null || analysis.amount <= 0) {
    return {
      decision: "retry",
      reasons: [...reasons, "unreadable_or_invalid_document"],
      amountVariance: variance(analysis.amount),
    };
  }

  if (analysis.confidence < threshold) {
    return {
      decision: "retry",
      reasons: [...reasons, "confidence_below_threshold"],
      amountVariance: variance(analysis.amount),
    };
  }

  return {
    decision: "approved",
    reasons,
    amountVariance: variance(analysis.amount),
  };
}

function variance(amount: number | null): number | null {
  return amount === null ? null : amount - RECEIPT_RULES.expectedCoreAmount;
}
