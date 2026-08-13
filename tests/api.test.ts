import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Orchestrator } from "../apps/api/src/orchestrator.js";
import { Store } from "../apps/api/src/store.js";
import { SessionManager } from "../apps/worker/src/session-manager.js";
import type { AiProvider } from "../apps/api/src/ai-service.js";
import { looksLikeUsableOpenAIKey } from "../apps/api/src/ai-service.js";
import { buildDeploymentReadiness } from "../apps/api/src/readiness.js";

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("M2/M3 persistence and safety", () => {
  it("no presenta una clave OpenAI recortada como configurada", () => {
    expect(looksLikeUsableOpenAIKey("sk-proj------xxxxxx")).toBe(false);
    expect(looksLikeUsableOpenAIKey(`sk-proj-${"a".repeat(48)}`)).toBe(true);
  });

  it("persists versioned flows and never stores an allowlisted phone in plaintext", () => {
    const { store, directory } = testStore();
    store.addAllowlist("5215551234567", "Brandon QA");

    const databaseBytes = readFileSync(join(directory, "test.sqlite"));
    expect(databaseBytes.includes(Buffer.from("5215551234567"))).toBe(false);
    expect(store.isAllowlisted("5215551234567@c.us")).toBe(true);

    const flow = store.listFlows()[0]!;
    const draft = store.getFlow(flow.id, "draft")!;
    draft.definition.copy.gate1 = "Nueva G1";
    expect(store.saveFlowDraft(flow.id, draft.definition)).toBe(2);
    expect(store.getFlow(flow.id, "active")?.definition.copy.gate1).not.toBe("Nueva G1");
    store.publishFlow(flow.id);
    expect(store.getFlow(flow.id, "active")?.definition.copy.gate1).toBe("Nueva G1");
    store.close();
  });

  it("pins each conversation to the flow version that activated it", async () => {
    const { store } = testStore();
    const session = new SessionManager();
    session.useSimulator();
    const orchestrator = new Orchestrator(store, session, () => undefined);
    const contactRef = "5215551000090";
    store.addAllowlist(contactRef, "Pinned flow");
    store.updateSettings({ operatingMode: "closed_loop", globalKillSwitch: true });

    await orchestrator.handleInbound({
      providerMessageId: "pin-start",
      contactRef,
      body: "costura",
      type: "text",
      at: 1_000,
    });
    const conversation = store.listConversations()[0]!;
    const flow = store.listFlows()[0]!;
    const draft = store.getFlow(flow.id, "draft")!;
    draft.definition.copy.gate2 = "COPY NUEVO QUE NO DEBE MEZCLARSE";
    store.saveFlowDraft(flow.id, draft.definition);
    store.publishFlow(flow.id);

    await orchestrator.handleInbound({
      providerMessageId: "pin-profile",
      contactRef,
      body: "Estoy aprendiendo",
      type: "text",
      at: 2_000,
    });

    expect(store.getConversation(conversation.id)?.flowVersion).toBe(1);
    expect(
      (store.listOutbox() as Array<{ payload: { body?: string } }>).some((item) =>
        item.payload.body?.includes("COPY NUEVO"),
      ),
    ).toBe(false);
    store.close();
  });

  it("requires the exact nine readable flow assets for readiness", () => {
    const { store, directory } = testStore();
    const flow = store.listFlows()[0]!;
    const draft = store.getFlow(flow.id, "draft")!;
    const assets = [
      ...draft.definition.assets.afterGate1,
      ...draft.definition.assets.afterGate2,
      ...draft.definition.assets.deliveryBundle,
    ];
    for (const asset of assets) {
      const path = join(directory, `${asset.id}.bin`);
      writeFileSync(path, Buffer.from(asset.id));
      asset.path = path;
    }
    store.saveFlowDraft(flow.id, draft.definition);
    store.publishFlow(flow.id);

    const ready = buildDeploymentReadiness({
      store,
      ai: fakeAi().status(),
      session: new SessionManager().useSimulator(),
    });
    expect(ready.checks.find((check) => check.id === "flow_assets")?.status).toBe("pass");

    const broken = store.getFlow(flow.id, "draft")!;
    broken.definition.assets.afterGate1[0]!.path = directory;
    store.saveFlowDraft(flow.id, broken.definition);
    store.publishFlow(flow.id);
    const notReady = buildDeploymentReadiness({
      store,
      ai: fakeAi().status(),
      session: new SessionManager().useSimulator(),
    });
    expect(notReady.checks.find((check) => check.id === "flow_assets")?.status).toBe("pending");
    store.close();
  });

  it("shadow mode records inbound but generates no outbound", async () => {
    const { store } = testStore();
    const session = new SessionManager();
    session.useSimulator();
    const orchestrator = new Orchestrator(store, session, () => undefined);
    store.addAllowlist("5215551000001", "Shadow QA");

    await orchestrator.handleInbound({
      providerMessageId: "shadow-1",
      contactRef: "5215551000001",
      body: "costura",
      type: "text",
      at: 1_000,
    });

    expect(store.listConversations()).toHaveLength(1);
    expect(store.listOutbox()).toHaveLength(0);
    store.close();
  });

  it("closed loop creates a preview and only sends after approval with kill switch off", async () => {
    const { store } = testStore();
    const session = new SessionManager();
    session.useSimulator();
    const orchestrator = new Orchestrator(store, session, () => undefined);
    store.addAllowlist("5215551000002", "Closed QA");
    store.updateSettings({
      operatingMode: "closed_loop",
      outboxMode: "preview",
      globalKillSwitch: false,
    });

    await orchestrator.handleInbound({
      providerMessageId: "closed-1",
      contactRef: "5215551000002",
      body: "Quiero información de costura",
      type: "text",
      at: 2_000,
    });

    const draft = store.listOutbox("draft") as Array<{ id: string; payload: { body: string } }>;
    expect(draft).toHaveLength(1);
    expect(draft[0]?.payload.body).toContain("¿ya coses");

    await orchestrator.approveOutbox(draft[0]!.id);

    expect(store.listOutbox("sent")).toHaveLength(1);
    store.close();
  });

  it("ignores contacts outside allowlist without creating a conversation", async () => {
    const { store } = testStore();
    const session = new SessionManager();
    session.useSimulator();
    const orchestrator = new Orchestrator(store, session, () => undefined);
    store.updateSettings({ operatingMode: "closed_loop" });

    await orchestrator.handleInbound({
      providerMessageId: "outsider-1",
      contactRef: "5215551999999",
      body: "costura",
      type: "text",
      at: 3_000,
    });

    expect(store.listConversations()).toHaveLength(0);
    expect(store.listOutbox()).toHaveLength(0);
    store.close();
  });

  it("accepts any individual inbound when public contact policy is active", async () => {
    const { store } = testStore();
    const session = new SessionManager();
    session.useSimulator();
    const orchestrator = new Orchestrator(store, session, () => undefined);
    store.updateSettings({
      operatingMode: "closed_loop",
      contactPolicy: "all_inbound",
      globalKillSwitch: true,
    });

    await orchestrator.handleInbound({
      providerMessageId: "public-1",
      contactRef: "5215551888888",
      body: "Quiero información de costura",
      type: "text",
      at: 3_500,
    });

    expect(store.listConversations()).toHaveLength(1);
    expect(store.listOutbox("draft")).toHaveLength(1);
    store.close();
  });

  it("uses the seller LLM for questions without letting it skip the current gate", async () => {
    const { store } = testStore();
    const session = new SessionManager();
    session.useSimulator();
    const ai = fakeAi();
    const orchestrator = new Orchestrator(store, session, () => undefined, ai);
    const contactRef = "5215551000003";
    store.addAllowlist(contactRef, "Seller AI");
    store.updateSettings({ operatingMode: "closed_loop", globalKillSwitch: true });

    await orchestrator.handleInbound({
      providerMessageId: "seller-start",
      contactRef,
      body: "costura",
      type: "text",
      at: 1_000,
    });
    const conversation = store.listConversations()[0]!;
    await orchestrator.handleInbound({
      providerMessageId: "seller-profile",
      contactRef,
      body: "Apenas estoy aprendiendo",
      type: "text",
      at: 2_000,
    });
    await orchestrator.handleInbound({
      providerMessageId: "seller-question",
      contactRef,
      body: "¿Los moldes vienen en PDF?",
      type: "text",
      at: 3_000,
    });

    expect(store.getConversation(conversation.id)?.state).toBe("AWAITING_PITCH_CONFIRMATION");
    expect(
      (store.listOutbox() as Array<{ payload: { body?: string } }>).some((item) =>
        item.payload.body?.includes("PDF listos para descargar"),
      ),
    ).toBe(true);
    store.close();
  });

  it("enforces the seller AI hourly limit", async () => {
    const previousLimit = process.env.AI_MAX_SELLER_CALLS_PER_CONTACT_HOUR;
    process.env.AI_MAX_SELLER_CALLS_PER_CONTACT_HOUR = "1";
    const { store } = testStore();
    const session = new SessionManager();
    session.useSimulator();
    let calls = 0;
    const ai = fakeAi();
    const countedAi: AiProvider = {
      ...ai,
      answerSeller: async (input) => {
        calls += 1;
        if (calls === 1) throw new Error("temporary OpenAI failure");
        return ai.answerSeller(input);
      },
    };
    const orchestrator = new Orchestrator(store, session, () => undefined, countedAi);
    const contactRef = "5215551000013";
    store.addAllowlist(contactRef, "Seller limit");
    store.updateSettings({ operatingMode: "closed_loop", globalKillSwitch: true });

    await orchestrator.handleInbound({
      providerMessageId: "limit-start",
      contactRef,
      body: "costura",
      type: "text",
      at: 1_000,
    });
    await orchestrator.handleInbound({
      providerMessageId: "limit-profile",
      contactRef,
      body: "Estoy aprendiendo",
      type: "text",
      at: 2_000,
    });
    await orchestrator.handleInbound({
      providerMessageId: "limit-question-1",
      contactRef,
      body: "¿Vienen en PDF?",
      type: "text",
      at: Date.now(),
    });
    await orchestrator.handleInbound({
      providerMessageId: "limit-question-2",
      contactRef,
      body: "¿Cómo se descargan?",
      type: "text",
      at: Date.now() + 1,
    });

    expect(calls).toBe(1);
    expect(
      store.countRecentEvents(
        store.listConversations()[0]!.id,
        "ai.seller.started",
        Date.now() - 60 * 60 * 1_000,
      ),
    ).toBe(1);
    store.close();
    if (previousLimit === undefined) delete process.env.AI_MAX_SELLER_CALLS_PER_CONTACT_HOUR;
    else process.env.AI_MAX_SELLER_CALLS_PER_CONTACT_HOUR = previousLimit;
  });

  it("analyzes a receipt with AI and keeps reconciliation as a separate manual state", async () => {
    const { store, directory } = testStore();
    const session = new SessionManager();
    session.useSimulator();
    const orchestrator = new Orchestrator(store, session, () => undefined, fakeAi());
    const contactRef = "5215551000004";
    store.addAllowlist(contactRef, "Receipt AI");
    store.updateSettings({ operatingMode: "closed_loop", globalKillSwitch: true });

    await orchestrator.handleInbound({
      providerMessageId: "receipt-start",
      contactRef,
      body: "costura",
      type: "text",
      at: 1_000,
    });
    const id = store.listConversations()[0]!.id;
    await orchestrator.applyInput(id, { id: "profile", type: "inbound_text", intent: "reply", at: 2_000 });
    await orchestrator.applyInput(id, { id: "pitch", type: "inbound_text", intent: "affirmative", at: 3_000 });
    await orchestrator.applyInput(id, { id: "agreement", type: "inbound_text", intent: "accept_agreement", at: 4_000 });
    await orchestrator.applyInput(id, { id: "delivered", type: "delivery_completed", deliveredCount: 5, at: 5_000 });
    await orchestrator.applyInput(id, { id: "payment-job", type: "timer_fired", timer: "send_payment_instructions", at: 6_000 });
    await orchestrator.applyInput(id, { id: "payment-sent", type: "payment_instructions_sent", at: 7_000 });

    const mediaPath = join(directory, "receipt.png");
    writeFileSync(mediaPath, Buffer.from("fake-receipt-image"));
    await orchestrator.handleInbound({
      providerMessageId: "receipt-image",
      contactRef,
      body: "comprobante.png",
      type: "image",
      mediaPath,
      mediaSha256: "receipt-hash-ai",
      mimeType: "image/png",
      at: 8_000,
    });

    expect(store.getConversation(id)?.state).toBe("RECEIPT_APPROVED");
    expect(store.getConversation(id)?.domain.reconciledAt).toBeNull();
    store.close();
  });

  it("reserves receipt upload attempts atomically before media is stored", async () => {
    const { store } = testStore();
    const session = new SessionManager();
    session.useSimulator();
    const orchestrator = new Orchestrator(store, session, () => undefined, fakeAi());
    const contactRef = "5215551000091";
    store.addAllowlist(contactRef, "Media quota");
    store.updateSettings({ operatingMode: "closed_loop", globalKillSwitch: true });
    await orchestrator.handleInbound({
      providerMessageId: "quota-start",
      contactRef,
      body: "costura",
      type: "text",
      at: 1_000,
    });
    const id = store.listConversations()[0]!.id;
    await orchestrator.applyInput(id, { id: "q-profile", type: "inbound_text", intent: "reply", at: 2_000 });
    await orchestrator.applyInput(id, { id: "q-pitch", type: "inbound_text", intent: "affirmative", at: 3_000 });
    await orchestrator.applyInput(id, { id: "q-agreement", type: "inbound_text", intent: "accept_agreement", at: 4_000 });
    await orchestrator.applyInput(id, { id: "q-delivery", type: "delivery_completed", deliveredCount: 5, at: 5_000 });
    await orchestrator.applyInput(id, { id: "q-payment-job", type: "timer_fired", timer: "send_payment_instructions", at: 6_000 });
    await orchestrator.applyInput(id, { id: "q-payment-sent", type: "payment_instructions_sent", at: 7_000 });

    expect(store.reserveReceiptMediaAttempt(contactRef, 2)).toBe(true);
    expect(store.reserveReceiptMediaAttempt(contactRef, 2)).toBe(true);
    expect(store.reserveReceiptMediaAttempt(contactRef, 2)).toBe(false);
    store.close();
  });
});

function fakeAi(): AiProvider {
  return {
    status: () => ({
      provider: "openai",
      configured: true,
      sellerModel: "fake-seller",
      receiptModel: "fake-receipt",
      keyHint: "•••• configurada",
    }),
    answerSeller: async () => ({
      classification: "product_question",
      reply: "Sí, son PDF listos para descargar y usar.",
      reason: "known_product_fact",
    }),
    analyzeReceipt: async () => ({
      documentLikelyValid: true,
      amount: 97,
      currency: "MXN",
      date: "2026-08-13",
      originBank: "Banco de prueba",
      recipient: "Titular de prueba",
      destinationLast4: null,
      reference: "TEST-001",
      statusSeen: "completed",
      confidence: 0.97,
      reasons: [],
    }),
  };
}

function testStore(): { store: Store; directory: string } {
  const directory = mkdtempSync(join(tmpdir(), "vibe-wa-test-"));
  temporaryDirectories.push(directory);
  return {
    directory,
    store: new Store(join(directory, "test.sqlite"), join(directory, "test.key")),
  };
}
