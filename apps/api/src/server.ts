import { createHash, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { loadEnvFile } from "node:process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, extname, resolve, sep } from "node:path";
import { Orchestrator } from "./orchestrator.js";
import { buildDeploymentReadiness } from "./readiness.js";
import { Store } from "./store.js";
import type { ApiEvent, FlowDefinition } from "./types.js";
import { withFlowDefaults } from "./default-flow.js";
import {
  containsRawClabe,
  isCompletePaymentProfile,
  mergePaymentEditorInput,
  paymentEditorView,
  paymentTemplateValidationErrors,
  paymentValidationErrors,
} from "./payment-profile.js";
import { SessionManager } from "../../worker/src/session-manager.js";

try {
  loadEnvFile(".env");
} catch {
  // `.env` is optional; safe defaults keep real sending blocked.
}

const host = process.env.API_HOST ?? "127.0.0.1";
const port = Number(process.env.API_PORT ?? 8787);
const allowedOrigin = process.env.APP_ORIGIN ?? "http://localhost:3000";
const store = new Store();
const session = new SessionManager();
const sseClients = new Set<ServerResponse>();

function notify(type: string, payload: unknown): void {
  const event: ApiEvent = { id: randomUUID(), type, payload, at: Date.now() };
  const serialized = `id: ${event.id}\nevent: ${type}\ndata: ${JSON.stringify(event)}\n\n`;
  for (const client of sseClients) client.write(serialized);
}

const orchestrator = new Orchestrator(store, session, notify);
orchestrator.start();
runRetention();
const retentionTimer = setInterval(runRetention, 6 * 60 * 60 * 1_000);
retentionTimer.unref();
session.on("changed", (snapshot) => notify("session.changed", snapshot));
session.on("media-error", (payload) => notify("receipt.media_error", payload));

const server = createServer(async (request, response) => {
  applyHeaders(response);
  if (request.method === "OPTIONS") return empty(response, 204);
  try {
    const url = new URL(request.url ?? "/", `http://${request.headers.host ?? `${host}:${port}`}`);
    const path = url.pathname;

    if (request.method === "GET" && path === "/api/events") {
      response.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      response.write(`event: connected\ndata: ${JSON.stringify({ at: Date.now() })}\n\n`);
      sseClients.add(response);
      request.on("close", () => sseClients.delete(response));
      return;
    }

    if (request.method === "GET" && path === "/api/health") {
      return json(response, 200, {
        ok: true,
        service: "vibe-wa-api",
        session: session.getSnapshot().status,
        ai: orchestrator.ai.status().configured,
        database: "sqlite",
        at: Date.now(),
      });
    }

    if (request.method === "GET" && path === "/api/readiness") {
      return json(response, 200, readiness());
    }

    if (request.method === "GET" && path === "/api/bootstrap") {
      return json(response, 200, bootstrap());
    }

    if (request.method === "PATCH" && path === "/api/settings") {
      const body = await readJson(request);
      const settings = store.updateSettings(body);
      notify("settings.updated", settings);
      return json(response, 200, settings);
    }

    if (request.method === "GET" && path === "/api/session") {
      return json(response, 200, session.getSnapshot());
    }

    if (request.method === "POST" && path === "/api/session/connect") {
      const body = await readJson(request);
      if (body.confirm !== true) return json(response, 400, { error: "Explicit confirmation required" });
      const snapshot = await session.connectOpenWa(
        String(body.sessionId ?? store.getSettings().sessionId),
      );
      return json(response, 200, snapshot);
    }

    if (request.method === "POST" && path === "/api/session/simulator") {
      await session.disconnect();
      return json(response, 200, session.useSimulator());
    }

    if (request.method === "POST" && path === "/api/session/disconnect") {
      return json(response, 200, await session.disconnect());
    }

    if (request.method === "POST" && path === "/api/session/logout") {
      const body = await readJson(request);
      if (body.confirm !== true) return json(response, 400, { error: "Explicit confirmation required" });
      return json(response, 200, await session.logout());
    }

    if (request.method === "POST" && path === "/api/allowlist") {
      const body = await readJson(request);
      const contactRef = String(body.contactRef ?? "");
      if (contactRef.replace(/\D/g, "").length < 10) {
        return json(response, 400, { error: "Número inválido; incluye código de país" });
      }
      const id = store.addAllowlist(contactRef, String(body.label ?? "QA"));
      notify("allowlist.updated", { id });
      return json(response, 201, { id, allowlist: store.listAllowlist() });
    }

    const allowlistMatch = path.match(/^\/api\/allowlist\/([^/]+)$/);
    if (allowlistMatch && request.method === "PATCH") {
      const body = await readJson(request);
      store.setAllowlistEnabled(allowlistMatch[1]!, body.enabled === true);
      notify("allowlist.updated", { id: allowlistMatch[1] });
      return json(response, 200, store.listAllowlist());
    }
    if (allowlistMatch && request.method === "DELETE") {
      store.removeAllowlist(allowlistMatch[1]!);
      notify("allowlist.updated", { id: allowlistMatch[1] });
      return json(response, 200, store.listAllowlist());
    }

    if (request.method === "GET" && path === "/api/conversations") {
      return json(response, 200, store.listConversations());
    }

    const conversationMatch = path.match(/^\/api\/conversations\/([^/]+)$/);
    if (conversationMatch && request.method === "GET") {
      const detail = store.getConversationDetail(conversationMatch[1]!);
      return detail ? json(response, 200, detail) : json(response, 404, { error: "Not found" });
    }

    const handoffMatch = path.match(/^\/api\/conversations\/([^/]+)\/human-control$/);
    if (handoffMatch && request.method === "POST") {
      const body = await readJson(request);
      store.setHumanControl(handoffMatch[1]!, body.enabled === true);
      notify("conversation.updated", { conversationId: handoffMatch[1] });
      return json(response, 200, store.getConversationDetail(handoffMatch[1]!));
    }

    const auditMatch = path.match(/^\/api\/conversations\/([^/]+)\/audit$/);
    if (auditMatch && request.method === "POST") {
      const body = await readJson(request);
      const conversation = store.getConversation(auditMatch[1]!);
      if (!conversation) return json(response, 404, { error: "Conversation not found" });
      if (conversation.state !== "RECEIPT_APPROVED") {
        return json(response, 409, { error: "The receipt is not awaiting manual audit" });
      }
      if (body.confirm !== true) {
        return json(response, 400, { error: "Explicit confirmation required" });
      }
      if (body.result !== "reconciled" && body.result !== "rejected") {
        return json(response, 400, { error: "Result must be reconciled or rejected" });
      }
      const reconciledAmount = Number(body.reconciledAmount);
      if (
        body.result === "reconciled" &&
        (!Number.isFinite(reconciledAmount) || reconciledAmount <= 0)
      ) {
        return json(response, 400, { error: "A positive reconciled amount is required" });
      }
      await orchestrator.applyInput(auditMatch[1]!, {
        id: `audit:${randomUUID()}`,
        type: "audit_completed",
        at: Date.now(),
        result: body.result,
        ...(body.result === "reconciled" && Number.isFinite(reconciledAmount)
          ? { reconciledAmount }
          : {}),
      });
      return json(response, 200, store.getConversationDetail(auditMatch[1]!));
    }

    const manualMatch = path.match(/^\/api\/conversations\/([^/]+)\/messages$/);
    if (manualMatch && request.method === "POST") {
      const body = await readJson(request);
      const text = String(body.body ?? "").trim();
      if (!text) return json(response, 400, { error: "Mensaje vacío" });
      const id = await orchestrator.createManualMessage(manualMatch[1]!, text);
      return json(response, 201, { id });
    }

    if (request.method === "GET" && path === "/api/outbox") {
      return json(response, 200, store.listOutbox(url.searchParams.get("status") ?? undefined));
    }

    const approveMatch = path.match(/^\/api\/outbox\/([^/]+)\/approve$/);
    if (approveMatch && request.method === "POST") {
      await orchestrator.approveOutbox(approveMatch[1]!);
      return json(response, 200, { ok: true });
    }

    const cancelMatch = path.match(/^\/api\/outbox\/([^/]+)\/cancel$/);
    if (cancelMatch && request.method === "POST") {
      orchestrator.cancelOutbox(cancelMatch[1]!);
      return json(response, 200, { ok: true });
    }

    if (request.method === "GET" && path === "/api/flows") {
      return json(response, 200, store.listFlows());
    }

    if (request.method === "POST" && path === "/api/flows") {
      let definition: FlowDefinition;
      try {
        definition = validateFlow(await readJson(request));
      } catch (error) {
        return json(response, 400, { error: safeError(error) });
      }
      const id = store.createFlow(definition);
      notify("flow.updated", { id });
      return json(response, 201, { id });
    }

    const flowMatch = path.match(/^\/api\/flows\/([^/]+)$/);
    if (flowMatch && request.method === "GET") {
      const draft = store.getFlow(flowMatch[1]!, "draft");
      const active = store.getFlow(flowMatch[1]!, "active");
      return draft
        ? json(response, 200, {
            draft: flowVersionEditorView(draft),
            active: active ? flowVersionEditorView(active) : null,
          })
        : json(response, 404, { error: "Not found" });
    }
    if (flowMatch && request.method === "PUT") {
      const current = store.getFlow(flowMatch[1]!, "draft");
      if (!current) return json(response, 404, { error: "Not found" });
      let definition: FlowDefinition;
      try {
        definition = validateFlow(await readJson(request), current.definition);
      } catch (error) {
        return json(response, 400, { error: safeError(error) });
      }
      const version = store.saveFlowDraft(flowMatch[1]!, definition);
      notify("flow.updated", { id: flowMatch[1], version });
      const draft = store.getFlow(flowMatch[1]!, "draft");
      return json(response, 200, {
        version,
        draft: draft ? flowVersionEditorView(draft) : null,
      });
    }

    const publishMatch = path.match(/^\/api\/flows\/([^/]+)\/publish$/);
    if (publishMatch && request.method === "POST") {
      const draft = store.getFlow(publishMatch[1]!, "draft");
      if (!draft) return json(response, 404, { error: "Not found" });
      try {
        assertFlowPublishable(draft.definition);
      } catch (error) {
        return json(response, 400, { error: safeError(error) });
      }
      const version = store.publishFlow(publishMatch[1]!);
      notify("flow.published", { id: publishMatch[1], version });
      return json(response, 200, { version });
    }

    const cloneMatch = path.match(/^\/api\/flows\/([^/]+)\/clone$/);
    if (cloneMatch && request.method === "POST") {
      const source = store.getFlow(cloneMatch[1]!, "draft");
      if (!source) return json(response, 404, { error: "Not found" });
      const suffix = Date.now().toString().slice(-6);
      const definition = structuredClone(source.definition);
      definition.name = `${definition.name} · copia`;
      definition.slug = `${definition.slug}-copia-${suffix}`;
      definition.isDefault = false;
      definition.enabled = false;
      definition.payment = { bank: "", holder: "", clabe: "", destinationLast4: "" };
      const id = store.createFlow(definition);
      notify("flow.updated", { id });
      return json(response, 201, { id });
    }

    const simulateMatch = path.match(/^\/api\/flows\/([^/]+)\/simulate$/);
    if (simulateMatch && request.method === "POST") {
      const flow = store.getFlow(simulateMatch[1]!, "draft");
      if (!flow) return json(response, 404, { error: "Not found" });
      return json(response, 200, simulationPreview(flow.definition));
    }

    if (request.method === "POST" && path === "/api/assets") {
      const filename = safeFilename(String(request.headers["x-filename"] ?? "asset.bin"));
      const kind = String(request.headers["x-asset-kind"] ?? "");
      const mimeType = String(request.headers["content-type"] ?? "application/octet-stream")
        .split(";")[0]!;
      const maxBytes = validateAssetUpload(kind, filename, mimeType);
      const data = await readBuffer(request, maxBytes);
      const directory = resolve("./data/assets");
      mkdirSync(directory, { recursive: true });
      const target = resolve(directory, `${randomUUID()}${extname(filename)}`);
      writeFileSync(target, data, { mode: 0o600 });
      notify("asset.uploaded", { filename, bytes: data.length });
      return json(response, 201, { path: target, filename, bytes: data.length });
    }

    if (request.method === "POST" && path === "/api/test/inbound") {
      if (session.getSnapshot().provider !== "simulator") {
        return json(response, 409, { error: "Activa el simulador antes de inyectar mensajes" });
      }
      const body = await readJson(request);
      await orchestrator.injectTestInbound({
        contactRef: String(body.contactRef ?? ""),
        displayName: String(body.displayName ?? "Prueba local"),
        body: String(body.body ?? ""),
        type: body.type ?? "text",
      });
      return json(response, 202, { ok: true });
    }

    if (request.method === "POST" && path === "/api/test/receipt") {
      if (session.getSnapshot().provider !== "simulator") {
        return json(response, 409, { error: "Activa el simulador antes de probar comprobantes" });
      }
      const contactRef = String(request.headers["x-contact-ref"] ?? "").replace(/\D/g, "");
      const mediaLimit = Number(process.env.RECEIPT_MEDIA_MAX_PER_CONTACT_HOUR ?? 4) || 4;
      if (
        !store.isContactAllowed(contactRef) ||
        !store.reserveReceiptMediaAttempt(contactRef, mediaLimit)
      ) {
        return json(response, 409, {
          error: "La conversación aún no espera un comprobante o superó el límite de archivos",
        });
      }
      const filename = safeFilename(String(request.headers["x-filename"] ?? "receipt.jpg"));
      const mimeType = String(request.headers["content-type"] ?? "image/jpeg").split(";")[0]!;
      const data = await readBuffer(request, 12 * 1024 * 1024);
      const mediaSha256 = createHash("sha256").update(data).digest("hex");
      const directory = resolve(process.env.RECEIPT_MEDIA_DIR ?? "./data/receipts");
      mkdirSync(directory, { recursive: true });
      const target = resolve(directory, `${mediaSha256}${extname(filename) || ".jpg"}`);
      writeFileSync(target, data, { mode: 0o600 });
      await orchestrator.injectTestInbound({
        contactRef,
        displayName: "Prueba de comprobante",
        body: filename,
        type: mimeType === "application/pdf" ? "document" : "image",
        mediaSha256,
        mediaPath: target,
        mimeType,
      });
      return json(response, 202, { ok: true, mediaSha256 });
    }

    return json(response, 404, { error: "Route not found" });
  } catch (error) {
    return json(response, 500, { error: safeError(error) });
  }
});

server.listen(port, host, () => {
  console.log(`Vibe Conversa API listening on http://${host}:${port}`);
  if (process.env.OPENWA_ENABLED === "true") {
    session.startAutoConnect(store.getSettings().sessionId);
  }
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, async () => {
    clearInterval(retentionTimer);
    orchestrator.stop();
    await session.disconnect();
    store.close();
    server.close(() => process.exit(0));
  });
}

function bootstrap(): unknown {
  return {
    summary: store.summary(),
    settings: store.getSettings(),
    ai: orchestrator.ai.status(),
    session: session.getSnapshot(),
    allowlist: store.listAllowlist(),
    flows: store.listFlows(),
    conversations: store.listConversations(),
    outbox: store.listOutbox(),
    readiness: readiness(),
  };
}

function readiness() {
  return buildDeploymentReadiness({
    store,
    ai: orchestrator.ai.status(),
    session: session.getSnapshot(),
  });
}

function runRetention(): void {
  const days = Math.max(1, Math.min(365, Number(process.env.DATA_RETENTION_DAYS ?? 30) || 30));
  const cutoff = Date.now() - days * 24 * 60 * 60 * 1_000;
  const paths = store.expiredReceiptMediaPaths(cutoff);
  const root = resolve(process.env.RECEIPT_MEDIA_DIR ?? "./data/receipts");
  let failed = false;
  for (const path of paths) {
    const target = resolve(path);
    if (!target.startsWith(`${root}${sep}`)) {
      failed = true;
      store.event("retention.receipt_media_path_rejected", { path: basename(target) });
      continue;
    }
    try {
      rmSync(target, { force: true });
    } catch (error) {
      failed = true;
      store.event("retention.receipt_media_delete_failed", {
        path: basename(target),
        error: safeError(error),
      });
    }
  }
  if (!failed) store.purgeExpiredReceiptMediaRows(cutoff);
}

function applyHeaders(response: ServerResponse): void {
  response.setHeader("access-control-allow-origin", allowedOrigin);
  response.setHeader("access-control-allow-methods", "GET,POST,PUT,PATCH,DELETE,OPTIONS");
  response.setHeader(
    "access-control-allow-headers",
    "content-type,x-filename,x-asset-kind,x-contact-ref",
  );
  response.setHeader("x-content-type-options", "nosniff");
  response.setHeader("cache-control", "no-store");
}

function json(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(body));
}

function empty(response: ServerResponse, status: number): void {
  response.writeHead(status);
  response.end();
}

async function readJson(request: IncomingMessage): Promise<any> {
  const buffer = await readBuffer(request, 2 * 1024 * 1024);
  if (buffer.length === 0) return {};
  return JSON.parse(buffer.toString("utf8"));
}

async function readBuffer(request: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.length;
    if (total > maxBytes) throw new Error("Payload too large");
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

function validateFlow(input: any, existing?: FlowDefinition): FlowDefinition {
  if (!input || input.schemaVersion !== 1 || typeof input.name !== "string") {
    throw new Error("Invalid flow definition");
  }
  if (!Array.isArray(input.activationRules) || !input.copy || !input.assets || !input.timing) {
    throw new Error("Flow definition is incomplete");
  }
  const { paymentDelayMinutes, remarketing1Hours, remarketing2Hours } = input.timing;
  if (
    ![paymentDelayMinutes, remarketing1Hours, remarketing2Hours].every(
      (value) => typeof value === "number" && Number.isFinite(value),
    ) ||
    paymentDelayMinutes < 0 ||
    paymentDelayMinutes > 1_440 ||
    remarketing1Hours <= 0 ||
    remarketing1Hours > 168 ||
    remarketing2Hours <= remarketing1Hours ||
    remarketing2Hours > 720
  ) {
    throw new Error("Flow timing is outside the supported range");
  }
  if (
    !Array.isArray(input.assets.afterGate1) ||
    !Array.isArray(input.assets.afterGate2) ||
    !Array.isArray(input.assets.deliveryBundle) ||
    !Array.isArray(input.assets.postReceipt) ||
    input.assets.afterGate1.length !== 2 ||
    input.assets.afterGate2.length !== 2 ||
    input.assets.deliveryBundle.length !== 5
  ) {
    throw new Error("Flow must contain the 2 + 2 + 5 required assets");
  }
  const requiredAssets = [
    [input.assets.afterGate1, "audio_1", "audio"],
    [input.assets.afterGate1, "mockup", "image"],
    [input.assets.afterGate2, "offer", "image"],
    [input.assets.afterGate2, "audio_2", "audio"],
    ...Array.from({ length: 5 }, (_, index) => [
      input.assets.deliveryBundle,
      `core_${index + 1}`,
      "document",
    ]),
  ] as Array<[any[], string, string]>;
  if (
    requiredAssets.some(
      ([group, id, kind]) => !group.some((asset) => asset?.id === id && asset?.kind === kind),
    )
  ) {
    throw new Error("Flow asset identifiers or kinds are invalid");
  }
  const root = resolve("./data/assets");
  const assets = [
    ...input.assets.afterGate1,
    ...input.assets.afterGate2,
    ...input.assets.deliveryBundle,
    ...(input.assets.postReceipt ?? []),
  ];
  for (const asset of assets) {
    if (!asset.path) continue;
    const target = resolve(String(asset.path));
    if (!target.startsWith(`${root}${sep}`)) {
      throw new Error("Flow assets must live inside the private asset directory");
    }
  }
  const payment = input.payment
    ? mergePaymentEditorInput(input.payment, existing?.payment)
    : existing?.payment ?? { bank: "", holder: "", clabe: "", destinationLast4: "" };
  const paymentErrors = paymentValidationErrors(payment);
  if (paymentErrors.length > 0) throw new Error(paymentErrors[0]);
  const templateErrors = paymentTemplateValidationErrors(
    String(input.copy.paymentInstructions ?? ""),
    false,
  );
  if (templateErrors.length > 0) throw new Error(templateErrors[0]);
  if (Object.values(input.copy).some((value) => containsRawClabe(String(value ?? "")))) {
    throw new Error("Usa {{CLABE}}; no escribas una CLABE completa dentro de los mensajes");
  }
  return withFlowDefaults({ ...input, payment } as FlowDefinition);
}

function simulationPreview(flow: FlowDefinition): unknown {
  const paymentPreview = renderPaymentPreview(flow);
  return {
    flow: flow.name,
    steps: [
      { at: "inbound", label: "G1", content: flow.copy.gate1 },
      { at: "respuesta G1", label: "Assets + G2", content: flow.copy.gate2, assets: flow.assets.afterGate1 },
      { at: "acepta G3", label: "Entrega 5/5", assets: flow.assets.deliveryBundle },
      { at: `+${flow.timing.paymentDelayMinutes} min`, label: "Instrucciones", content: paymentPreview },
      { at: `+${flow.timing.remarketing1Hours} h`, label: "RM1", content: flow.copy.remarketing1 },
      { at: `+${flow.timing.remarketing2Hours} h`, label: "RM2 final", content: flow.copy.remarketing2 },
    ],
    warnings: [
      ...(flow.assets.deliveryBundle.some((asset) => !asset.path) ? ["Faltan archivos en la entrega 5/5"] : []),
      ...(flow.activationRules.filter((rule) => rule.enabled).length === 0 ? ["No hay activadores habilitados"] : []),
      ...(!isCompletePaymentProfile(flow.payment) ? ["Faltan datos en la pestaña Cobro"] : []),
    ],
  };
}

function assertFlowPublishable(flow: FlowDefinition): void {
  if (!flow.enabled) return;
  const paymentErrors = paymentValidationErrors(flow.payment);
  if (paymentErrors.length > 0) throw new Error(paymentErrors[0]);
  if (!isCompletePaymentProfile(flow.payment)) {
    throw new Error("Completa banco, titular y CLABE en la pestaña Cobro antes de publicar");
  }
  const templateErrors = paymentTemplateValidationErrors(flow.copy.paymentInstructions, true);
  if (templateErrors.length > 0) throw new Error(templateErrors[0]);
}

function flowVersionEditorView<T extends { definition: FlowDefinition }>(value: T) {
  return {
    ...value,
    definition: {
      ...value.definition,
      payment: paymentEditorView(value.definition.payment),
    },
  };
}

function renderPaymentPreview(flow: FlowDefinition): string {
  const values: Record<string, string> = {
    BANK: flow.payment.bank || "Banco sin configurar",
    HOLDER: flow.payment.holder || "Titular sin configurar",
    CLABE: flow.payment.destinationLast4
      ? `•••• •••• •••• ••${flow.payment.destinationLast4}`
      : "CLABE sin configurar",
    DESTINATION_LAST4: flow.payment.destinationLast4 || "••••",
  };
  return flow.copy.paymentInstructions.replace(
    /{{([A-Z0-9_]+)}}/g,
    (full, name: string) => values[name] ?? full,
  );
}

function safeFilename(value: string): string {
  const clean = basename(value).replace(/[^a-zA-Z0-9._-]/g, "-");
  return clean || "asset.bin";
}

function validateAssetUpload(kind: string, filename: string, mimeType: string): number {
  const extension = extname(filename).toLocaleLowerCase();
  if (
    kind === "audio" &&
    mimeType.startsWith("audio/") &&
    [".mp3", ".m4a", ".ogg", ".wav", ".aac"].includes(extension)
  ) {
    return 25 * 1024 * 1024;
  }
  if (
    kind === "image" &&
    ["image/jpeg", "image/png", "image/webp"].includes(mimeType) &&
    [".jpg", ".jpeg", ".png", ".webp"].includes(extension)
  ) {
    return 12 * 1024 * 1024;
  }
  if (kind === "document" && mimeType === "application/pdf" && extension === ".pdf") {
    return 40 * 1024 * 1024;
  }
  throw new Error("Tipo de archivo no permitido para este asset");
}

function safeError(error: unknown): string {
  return error instanceof Error ? error.message.slice(0, 500) : String(error).slice(0, 500);
}
