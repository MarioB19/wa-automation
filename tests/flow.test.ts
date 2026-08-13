import { describe, expect, it } from "vitest";
import {
  FLOW_TIMING,
  HOUR_MS,
  MINUTE_MS,
  newConversation,
  transition,
  validateReceiptAnalysis,
  type ReceiptAnalysis,
} from "../packages/domain/src/index.js";
import { PocHarness } from "../packages/testkit/src/index.js";

describe("Acuerdo v2 — dominio puro", () => {
  it("ejecuta los tiempos publicados por el flujo", () => {
    const queued = {
      ...newConversation("custom-timing"),
      state: "DELIVERY_QUEUED" as const,
    };
    const delivered = transition(
      queued,
      { id: "delivered-custom", type: "delivery_completed", deliveredCount: 5, at: 1_000 },
      { paymentDelayMs: 60_000, remarketing1DelayMs: 120_000, remarketing2DelayMs: 300_000 },
    );

    expect(delivered.effects).toContainEqual(
      expect.objectContaining({ type: "schedule_timer", runAt: 61_000 }),
    );

    const paymentQueued = {
      ...delivered.conversation,
      state: "PAYMENT_INSTRUCTIONS_QUEUED" as const,
    };
    const paymentSent = transition(
      paymentQueued,
      { id: "payment-custom", type: "payment_instructions_sent", at: 70_000 },
      { paymentDelayMs: 60_000, remarketing1DelayMs: 120_000, remarketing2DelayMs: 300_000 },
    );
    expect(
      paymentSent.effects
        .filter((effect) => effect.type === "schedule_timer")
        .map((effect) => effect.runAt),
    ).toEqual([190_000, 370_000]);
  });

  it("un primer inbound permitido genera únicamente G1", async () => {
    const harness = await boot();

    await harness.startFor();

    expect(harness.conversation.state).toBe("AWAITING_PROFILE_ANSWER");
    expect(harness.messaging.outbound).toHaveLength(1);
    expect(harness.messaging.outbound[0]?.content).toContain("¿ya coses");
  });

  it("ignora un contacto fuera de allowlist sin responder", async () => {
    const harness = await boot();

    const accepted = await harness.startFor("not-allowed");

    expect(accepted).toBe(false);
    expect(harness.conversation.state).toBe("NEW");
    expect(harness.messaging.outbound).toHaveLength(0);
  });

  it("el silencio en G1, G2 o G3 no agenda ni envía seguimiento", async () => {
    const atG1 = await boot();
    await atG1.startFor();

    const atG2 = await boot();
    await atG2.startFor();
    await atG2.text("reply");

    const atG3 = await boot();
    await atG3.startFor();
    await atG3.text("reply");
    await atG3.text("affirmative");

    for (const harness of [atG1, atG2, atG3]) {
      const before = harness.messaging.outbound.length;
      await harness.advanceBy(72 * HOUR_MS);
      expect(harness.messaging.outbound).toHaveLength(before);
      expect(harness.clock.pending()).toHaveLength(0);
    }
  });

  it("un sí en G1 y otro en G2 no entregan; solo la aceptación en G3 entrega 5/5", async () => {
    const harness = await boot();
    await harness.startFor();

    await harness.text("affirmative");
    expect(harness.conversation.state).toBe("AWAITING_PITCH_CONFIRMATION");
    expect(coreDeliveries(harness)).toHaveLength(0);

    await harness.text("affirmative");
    expect(harness.conversation.state).toBe("AWAITING_COMMITMENT");
    expect(coreDeliveries(harness)).toHaveLength(0);

    await harness.text("accept_agreement");
    expect(harness.conversation.state).toBe("DELIVERY_QUEUED");
    expect(coreDeliveries(harness)).toHaveLength(5);
  });

  it("un inbound duplicado no repite transición, copy ni archivos", async () => {
    const harness = await boot();
    await harness.startFor("qa-1", "start-fixed");
    await harness.startFor("qa-1", "start-fixed");

    expect(harness.messaging.outbound).toHaveLength(1);

    await harness.text("affirmative", { inputId: "g1-fixed" });
    const count = harness.messaging.outbound.length;
    await harness.text("affirmative", { inputId: "g1-fixed" });

    expect(harness.messaging.outbound).toHaveLength(count);
    expect(harness.conversation.state).toBe("AWAITING_PITCH_CONFIRMATION");
  });

  it("envía instrucciones una vez a los 30 min y ancla RM1/RM2 a 2 h/23 h", async () => {
    const harness = await reachDelivered();

    await harness.advanceBy(29 * MINUTE_MS);
    expect(paymentInstructions(harness)).toHaveLength(0);

    await harness.advanceBy(MINUTE_MS);
    expect(harness.conversation.state).toBe("PAYMENT_INSTRUCTIONS_SENT");
    expect(paymentInstructions(harness)).toHaveLength(1);
    expect(harness.clock.pending().map((job) => job.runAt)).toEqual([
      30 * MINUTE_MS + FLOW_TIMING.remarketing1DelayMs,
      30 * MINUTE_MS + FLOW_TIMING.remarketing2DelayMs,
    ]);

    await harness.advanceBy(2 * HOUR_MS);
    expect(harness.conversation.state).toBe("REMARKETING_1_SENT");
    expect(copyCount(harness, "RM1_COSTURA_V2")).toBe(1);

    await harness.advanceBy(20 * HOUR_MS + 59 * MINUTE_MS);
    expect(copyCount(harness, "RM2_COSTURA_V2_CIERRE")).toBe(0);
    await harness.advanceBy(MINUTE_MS);
    expect(harness.conversation.state).toBe("CLOSED_UNPAID");
    expect(copyCount(harness, "RM2_COSTURA_V2_CIERRE")).toBe(1);
  });

  it("un comprobante antes de RM1 cancela ambos recordatorios", async () => {
    const harness = await reachPaymentInstructions();

    await harness.submitReceipt("hash-valid-1");

    expect(harness.conversation.state).toBe("RECEIPT_UNDER_REVIEW");
    expect(harness.clock.pending()).toHaveLength(0);
    expect(harness.analyzedReceiptHashes).toEqual(["hash-valid-1"]);

    await harness.advanceBy(30 * HOUR_MS);
    expect(copyCount(harness, "RM1_COSTURA_V2")).toBe(0);
    expect(copyCount(harness, "RM2_COSTURA_V2_CIERRE")).toBe(0);
  });

  it("un comprobante entre RM1 y RM2 cancela el segundo toque", async () => {
    const harness = await reachPaymentInstructions();
    await harness.advanceBy(2 * HOUR_MS);
    expect(copyCount(harness, "RM1_COSTURA_V2")).toBe(1);

    await harness.submitReceipt("hash-after-rm1");
    await harness.advanceBy(30 * HOUR_MS);

    expect(harness.clock.pending()).toHaveLength(0);
    expect(copyCount(harness, "RM2_COSTURA_V2_CIERRE")).toBe(0);
  });

  it("la aprobación IA activa éxito y postpago; la conciliación financiera ocurre después", async () => {
    const harness = await reachPaymentInstructions();
    await harness.submitReceipt("hash-valid-2");

    await harness.resolveReceipt("hash-valid-2", approvedReceipt());

    expect(harness.conversation.state).toBe("RECEIPT_APPROVED");
    expect(harness.conversation.declaredAmount).toBe(97);
    expect(copyCount(harness, "aprobé tu comprobante")).toBe(1);

    await harness.audit("reconciled", 97);

    expect(harness.conversation.state).toBe("RECONCILED");
    expect(harness.conversation.reconciledAmount).toBe(97);
  });

  it("si Brandon detecta un falso después, registra rechazo sin mensajes automáticos", async () => {
    const harness = await reachPaymentInstructions();
    await harness.submitReceipt("hash-false");
    await harness.resolveReceipt("hash-false", approvedReceipt());
    const outboundBeforeAudit = harness.messaging.outbound.length;

    await harness.audit("rejected");

    expect(harness.conversation.state).toBe("REJECTED_AFTER_AUDIT");
    expect(harness.messaging.outbound).toHaveLength(outboundBeforeAudit);
    expect(harness.humanReviewReasons).toContain("receipt_rejected_after_audit");
  });

  it("un comprobante ilegible pide reintento y no reactiva remarketing", async () => {
    const harness = await reachPaymentInstructions();
    await harness.submitReceipt("hash-blurry");

    await harness.resolveReceipt("hash-blurry", {
      ...approvedReceipt(),
      documentLikelyValid: false,
      amount: null,
      confidence: 0.2,
    });

    expect(harness.conversation.state).toBe("AWAITING_RECEIPT_RETRY");
    expect(harness.clock.pending()).toHaveLength(0);
    expect(copyCount(harness, "imagen más clara")).toBe(1);
  });

  it("el mismo archivo recibido otra vez pasa a revisión humana", async () => {
    const harness = await reachPaymentInstructions();
    await harness.submitReceipt("hash-duplicate");
    await harness.resolveReceipt("hash-duplicate", {
      ...approvedReceipt(),
      documentLikelyValid: false,
      amount: null,
      confidence: 0.1,
    });

    await harness.submitReceipt("hash-duplicate");

    expect(harness.conversation.state).toBe("HUMAN_HANDOFF");
    expect(harness.humanReviewReasons).toContain("duplicate_receipt_hash");
  });

  it("opt-out y kill switch cancelan todos los jobs", async () => {
    const optOutHarness = await reachPaymentInstructions();
    await optOutHarness.text("opt_out");
    expect(optOutHarness.conversation.state).toBe("OPTED_OUT");
    expect(optOutHarness.clock.pending()).toHaveLength(0);

    const pausedHarness = await reachPaymentInstructions();
    await pausedHarness.dispatch({
      id: "pause-1",
      type: "system_paused",
      at: pausedHarness.clock.now,
      reason: "kill_switch",
    });
    expect(pausedHarness.conversation.state).toBe("SYSTEM_PAUSED");
    expect(pausedHarness.clock.pending()).toHaveLength(0);
  });
});

describe("validador determinista de comprobantes", () => {
  it("aprueba un monto distinto sin ajustarlo al precio", () => {
    const result = validateReceiptAnalysis(
      { ...approvedReceipt(), amount: 107.5 },
      {
        mediaSha256: "hash-107",
        priorApprovedHashes: [],
        expectedDestinationLast4: ["1111"],
      },
    );

    expect(result.decision).toBe("approved");
    expect(result.amountVariance).toBe(10.5);
  });

  it("manda a revisión una cuenta destino visible que no coincide", () => {
    const result = validateReceiptAnalysis(
      { ...approvedReceipt(), destinationLast4: "9999" },
      {
        mediaSha256: "hash-wrong-account",
        priorApprovedHashes: [],
        expectedDestinationLast4: ["1111", "2222"],
      },
    );

    expect(result.decision).toBe("human_review");
    expect(result.reasons).toContain("destination_mismatch");
  });
});

async function boot(): Promise<PocHarness> {
  const harness = new PocHarness();
  await harness.boot();
  return harness;
}

async function reachDelivered(): Promise<PocHarness> {
  const harness = await boot();
  await harness.startFor();
  await harness.text("reply");
  await harness.text("affirmative");
  await harness.text("accept_agreement");
  await harness.completeDelivery();
  return harness;
}

async function reachPaymentInstructions(): Promise<PocHarness> {
  const harness = await reachDelivered();
  await harness.advanceBy(30 * MINUTE_MS);
  return harness;
}

function approvedReceipt(): ReceiptAnalysis {
  return {
    documentLikelyValid: true,
    amount: 97,
    currency: "MXN",
    date: "2026-08-13",
    originBank: "SIMULATED_BANK",
    recipient: "TEST RECIPIENT",
    destinationLast4: "1111",
    reference: "TEST-REF-1",
    statusSeen: "completed",
    confidence: 0.96,
    reasons: [],
  };
}

function coreDeliveries(harness: PocHarness) {
  return harness.messaging.outbound.filter((message) =>
    message.content.startsWith("costura/core-"),
  );
}

function paymentInstructions(harness: PocHarness) {
  return harness.messaging.outbound.filter((message) =>
    message.content.startsWith("[SIMULATION:costura-test]"),
  );
}

function copyCount(harness: PocHarness, needle: string): number {
  return harness.messaging.outbound.filter((message) => message.content.includes(needle)).length;
}
