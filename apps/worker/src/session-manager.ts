import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type { InboundEnvelope, SessionStatus } from "../../api/src/types.js";

interface WaClient {
  onMessage(handler: (message: any) => Promise<void> | void): unknown | Promise<unknown>;
  onStateChanged?(handler: (state: string) => Promise<void> | void): unknown | Promise<unknown>;
  isConnected?(): Promise<boolean>;
  sendText(to: string, body: string): Promise<unknown>;
  sendFile?(to: string, path: string, filename: string, caption?: string): Promise<unknown>;
  decryptMedia?(message: unknown): Promise<string>;
  kill?(): Promise<void>;
  logout?(): Promise<void>;
}

type OpenWaModuleLoader = () => Promise<any>;

const loadOpenWaModule: OpenWaModuleLoader = () => import("@open-wa/wa-automate");

export const DEFAULT_OPENWA_CUSTOM_USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/151.0.0.0 Safari/537.36";

export interface SessionSnapshot {
  provider: "openwa" | "simulator";
  status: SessionStatus;
  sessionId: string;
  qrDataUrl: string | null;
  lastError: string | null;
  lastReadyAt: number | null;
  updatedAt: number;
}

export class SessionManager extends EventEmitter {
  private client: WaClient | null = null;
  private inboundHandler: ((input: InboundEnvelope) => Promise<void>) | null = null;
  private contactAuthorizer: (contactRef: string) => boolean = () => false;
  private mediaAuthorizer: (contactRef: string) => boolean = () => false;
  private autoReconnect = false;
  private reconnectAttempt = 0;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private connectPromise: Promise<SessionSnapshot> | null = null;
  private connectionGeneration = 0;
  private qrCleanup: (() => void) | null = null;
  private snapshot: SessionSnapshot = {
    provider: "simulator",
    status: "idle",
    sessionId: process.env.OPENWA_SESSION_ID ?? "vibe-wa-qa",
    qrDataUrl: null,
    lastError: null,
    lastReadyAt: null,
    updatedAt: Date.now(),
  };

  constructor(private readonly openWaModuleLoader: OpenWaModuleLoader = loadOpenWaModule) {
    super();
  }

  getSnapshot(): SessionSnapshot {
    return { ...this.snapshot };
  }

  onInbound(handler: (input: InboundEnvelope) => Promise<void>): void {
    this.inboundHandler = handler;
  }

  setContactAuthorizer(authorizer: (contactRef: string) => boolean): void {
    this.contactAuthorizer = authorizer;
  }

  setMediaAuthorizer(authorizer: (contactRef: string) => boolean): void {
    this.mediaAuthorizer = authorizer;
  }

  useSimulator(sessionId = "simulator"): SessionSnapshot {
    this.autoReconnect = false;
    this.cancelPendingConnection();
    this.snapshot = {
      provider: "simulator",
      status: "ready",
      sessionId,
      qrDataUrl: null,
      lastError: null,
      lastReadyAt: Date.now(),
      updatedAt: Date.now(),
    };
    this.emit("changed", this.getSnapshot());
    return this.getSnapshot();
  }

  startAutoConnect(sessionId: string): void {
    this.autoReconnect = true;
    this.clearReconnectTimer();
    void this.openSession(sessionId);
  }

  async connectOpenWa(sessionId: string): Promise<SessionSnapshot> {
    this.autoReconnect = true;
    this.clearReconnectTimer();
    return this.openSession(sessionId);
  }

  private async openSession(sessionId: string): Promise<SessionSnapshot> {
    if (this.connectPromise) return this.connectPromise;
    if (this.snapshot.status === "starting" || this.snapshot.status === "qr") {
      return this.getSnapshot();
    }
    const pending = this.openSessionInternal(sessionId);
    const tracked = pending.finally(() => {
      if (this.connectPromise === tracked) this.connectPromise = null;
    });
    this.connectPromise = tracked;
    return tracked;
  }

  private async openSessionInternal(sessionId: string): Promise<SessionSnapshot> {
    const generation = ++this.connectionGeneration;
    let createdClient: WaClient | null = null;
    await this.stopClient();
    this.setSnapshot({
      provider: "openwa",
      status: "starting",
      sessionId,
      qrDataUrl: null,
      lastError: null,
    });

    try {
      const sessionDataPath = resolve(process.env.SESSION_DATA_DIR ?? "./data/sessions");
      mkdirSync(sessionDataPath, { recursive: true });

      const module: any = await this.openWaModuleLoader();
      const create = module.create ?? module.default?.create;
      const ev = module.ev ?? module.default?.ev;
      if (typeof create !== "function") throw new Error("OpenWA create() unavailable");

      const qrListener = (data: unknown, emittedSessionId: string) => {
        if (
          generation !== this.connectionGeneration ||
          !this.autoReconnect ||
          emittedSessionId !== sessionId ||
          typeof data !== "string"
        ) {
          return;
        }
        const qrDataUrl = data.startsWith("data:image")
          ? data
          : `data:image/png;base64,${data}`;
        this.setSnapshot({ status: "qr", qrDataUrl });
      };
      const qrEvent = `qr.${sessionId}`;
      const cleanupQr = () => {
        if (typeof ev?.off === "function") ev.off(qrEvent, qrListener);
        else ev?.removeListener?.(qrEvent, qrListener);
        if (this.qrCleanup === cleanupQr) this.qrCleanup = null;
      };
      this.qrCleanup?.();
      this.qrCleanup = cleanupQr;
      ev?.on?.(qrEvent, qrListener);

      const client: WaClient = await create(openWaCreateOptions(sessionId, sessionDataPath));
      createdClient = client;
      if (generation !== this.connectionGeneration || !this.autoReconnect) {
        await killClient(client);
        return this.getSnapshot();
      }
      cleanupQr();
      this.client = client;

      const inboundListener = await client.onMessage(async (message: any) => {
        if (!this.inboundHandler || message?.fromMe || message?.isGroupMsg) return;
        const type = normalizeMessageType(message?.type, message?.mimetype);
        const body = String(message?.body ?? message?.caption ?? "").trim();
        const contactRef = resolveInboundContactRef(message);
        const media =
          (type === "image" || type === "document") &&
          this.contactAuthorizer(contactRef) &&
          this.mediaAuthorizer(contactRef)
            ? await this.saveAuthorizedMedia(message)
            : null;
        await this.inboundHandler({
          providerMessageId: String(message?.id ?? `${message?.from}:${message?.t}`),
          contactRef,
          displayName: message?.sender?.pushname ?? message?.notifyName ?? undefined,
          body,
          type,
          ...(media ?? {}),
          at: Number(message?.t ? message.t * 1000 : Date.now()),
        });
      });
      if (inboundListener === false) {
        throw new Error("OpenWA no pudo registrar el listener de mensajes entrantes");
      }
      if (generation !== this.connectionGeneration || !this.autoReconnect || this.client !== client) {
        await killClient(client);
        return this.getSnapshot();
      }

      if (client.onStateChanged) {
        const stateListener = await client.onStateChanged((state: string) => {
          if (generation !== this.connectionGeneration || this.client !== client) return;
          const normalized = state.toLocaleLowerCase();
          if (["tos_block", "smb_tos_block", "proxyblock", "deprecated_version"].includes(normalized)) {
            this.autoReconnect = false;
            this.clearReconnectTimer();
            this.setSnapshot({ status: "error", lastError: `OpenWA state: ${state}` });
            void this.stopClient();
          } else if (normalized === "unpaired") {
            this.setSnapshot({
              status: "disconnected",
              qrDataUrl: null,
              lastError: "La sesión requiere volver a escanear QR",
            });
            this.scheduleReconnect();
          } else if (
            ["unpaired_idle", "conflict", "disconnected", "unlaunched", "timeout"].includes(normalized)
          ) {
            this.setSnapshot({ status: "disconnected" });
            this.scheduleReconnect();
          } else if (normalized === "connected") {
            this.reconnectAttempt = 0;
            this.clearReconnectTimer();
            this.setSnapshot({ status: "ready", qrDataUrl: null, lastReadyAt: Date.now() });
          }
        });
        if (stateListener === false) {
          throw new Error("OpenWA no pudo registrar el listener de estado");
        }
      }
      if (generation !== this.connectionGeneration || !this.autoReconnect || this.client !== client) {
        await killClient(client);
        return this.getSnapshot();
      }
      if (client.isConnected && !(await client.isConnected())) {
        throw new Error("OpenWA creó el cliente, pero WhatsApp no está conectado");
      }
      if (generation !== this.connectionGeneration || !this.autoReconnect || this.client !== client) {
        await killClient(client);
        return this.getSnapshot();
      }

      this.reconnectAttempt = 0;
      this.clearReconnectTimer();
      this.setSnapshot({ status: "ready", qrDataUrl: null, lastReadyAt: Date.now() });
    } catch (error) {
      if (createdClient) {
        if (this.client === createdClient) await this.stopClient();
        else await killClient(createdClient);
      }
      if (generation !== this.connectionGeneration || !this.autoReconnect) {
        return this.getSnapshot();
      }
      this.setSnapshot({ status: "error", lastError: safeError(error) });
      if (isFatalRuntimeError(error)) {
        this.autoReconnect = false;
        this.clearReconnectTimer();
      } else {
        this.scheduleReconnect();
      }
    } finally {
      if (generation === this.connectionGeneration) this.qrCleanup?.();
    }
    return this.getSnapshot();
  }

  async disconnect(): Promise<SessionSnapshot> {
    this.autoReconnect = false;
    this.cancelPendingConnection();
    await this.stopClient();
    this.setSnapshot({ status: "idle", qrDataUrl: null });
    return this.getSnapshot();
  }

  async logout(): Promise<SessionSnapshot> {
    this.autoReconnect = false;
    this.cancelPendingConnection();
    const client = this.client;
    this.client = null;
    if (client) {
      try {
        await client.logout?.();
      } finally {
        try {
          await client.kill?.();
        } catch {
          // The WhatsApp unlink already succeeded.
        }
      }
    }
    this.setSnapshot({ status: "idle", qrDataUrl: null, lastReadyAt: null });
    return this.getSnapshot();
  }

  async sendText(contactRef: string, body: string): Promise<void> {
    this.assertReady();
    if (this.snapshot.provider === "simulator") return;
    const client = this.client;
    if (!client) throw new Error("OpenWA está listo sin un cliente de envío");
    assertOpenWaSendResult(await client.sendText(toChatId(contactRef), body), "texto");
  }

  async sendMedia(
    contactRef: string,
    path: string,
    filename: string,
    caption = "",
  ): Promise<void> {
    this.assertReady();
    if (this.snapshot.provider === "simulator") return;
    if (!this.client?.sendFile) throw new Error("OpenWA sendFile unavailable");
    assertOpenWaSendResult(
      await this.client.sendFile(toChatId(contactRef), path, filename, caption),
      "archivo",
    );
  }

  private async saveAuthorizedMedia(message: unknown): Promise<{
    mediaPath: string;
    mediaSha256: string;
    mimeType: string;
  } | null> {
    try {
      const dataUrl = await this.client?.decryptMedia?.(message);
      if (!dataUrl) return null;
      const match = /^data:([^;]+);base64,(.+)$/s.exec(dataUrl);
      if (!match) return null;
      const mimeType = match[1] ?? "application/octet-stream";
      const bytes = Buffer.from(match[2] ?? "", "base64");
      if (bytes.length === 0 || bytes.length > 12 * 1024 * 1024) return null;
      const mediaSha256 = createHash("sha256").update(bytes).digest("hex");
      const directory = resolve(process.env.RECEIPT_MEDIA_DIR ?? "./data/receipts");
      mkdirSync(directory, { recursive: true });
      const mediaPath = resolve(directory, `${mediaSha256}.${extensionFor(mimeType)}`);
      writeFileSync(mediaPath, bytes, { mode: 0o600 });
      return { mediaPath, mediaSha256, mimeType };
    } catch (error) {
      this.emit("media-error", { error: safeError(error) });
      return null;
    }
  }

  async injectInbound(input: InboundEnvelope): Promise<void> {
    if (!this.inboundHandler) throw new Error("Inbound handler unavailable");
    await this.inboundHandler(input);
  }

  private assertReady(): void {
    if (this.snapshot.status !== "ready") {
      throw new Error(`Session is ${this.snapshot.status}`);
    }
  }

  private setSnapshot(patch: Partial<SessionSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...patch, updatedAt: Date.now() };
    this.emit("changed", this.getSnapshot());
  }

  private async stopClient(): Promise<void> {
    const client = this.client;
    this.client = null;
    if (!client) return;
    try {
      await client.kill?.();
    } catch {
      // Local teardown is best-effort.
    }
  }

  private scheduleReconnect(): void {
    if (!this.autoReconnect || this.reconnectTimer || this.snapshot.status === "qr") return;
    const delay = Math.min(60_000, 2_000 * 2 ** Math.min(this.reconnectAttempt, 5));
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.openSession(this.snapshot.sessionId);
    }, delay);
    this.reconnectTimer.unref();
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
  }

  private cancelPendingConnection(): void {
    this.connectionGeneration += 1;
    this.connectPromise = null;
    this.qrCleanup?.();
    this.qrCleanup = null;
    this.clearReconnectTimer();
  }
}

export function openWaCreateOptions(
  sessionId: string,
  sessionDataPath: string,
  environment: NodeJS.ProcessEnv = process.env,
): Record<string, unknown> {
  assertNoNativeOpenWaEnvironmentOverrides(environment);
  const executablePath =
    environment.OPENWA_EXECUTABLE_PATH ||
    environment.PUPPETEER_EXECUTABLE_PATH ||
    environment.CHROME_PATH;
  return {
    sessionId,
    sessionDataPath,
    multiDevice: true,
    headless: environment.OPENWA_HEADLESS !== "false",
    useChrome: environment.OPENWA_USE_CHROME !== "false",
    // OpenWA 4.76.0 only forwards customUserAgent to Puppeteer in this branch.
    // Paths are explicit below, so enabling it does not opt into Docker defaults.
    inDocker: true,
    customUserAgent: resolveOpenWaCustomUserAgent(environment.OPENWA_CUSTOM_USER_AGENT),
    ...(executablePath ? { executablePath } : {}),
    authTimeout: 0,
    qrTimeout: 0,
    killProcessOnBrowserClose: false,
    logConsole: false,
    popup: false,
    onError: "THROW",
  };
}

function resolveOpenWaCustomUserAgent(configuredUserAgent: string | undefined): string {
  const userAgent = configuredUserAgent?.trim() || DEFAULT_OPENWA_CUSTOM_USER_AGENT;
  if (userAgent.length > 512 || /[\u0000-\u001f\u007f]/u.test(userAgent)) {
    throw new Error("OPENWA_CUSTOM_USER_AGENT must be a single line of at most 512 characters");
  }
  return userAgent;
}

function assertNoNativeOpenWaEnvironmentOverrides(environment: NodeJS.ProcessEnv): void {
  const nativeOverrides = Object.keys(environment)
    .filter((key) => key.startsWith("WA_") && Boolean(environment[key]))
    .sort();
  if (nativeOverrides.length === 0) return;
  throw new Error(
    `Unsupported native OpenWA environment variables: ${nativeOverrides.join(", ")}. Use the OPENWA_* variables documented by Vibe Conversa`,
  );
}

async function killClient(client: WaClient): Promise<void> {
  try {
    await client.kill?.();
  } catch {
    // A superseded connection is best-effort cleanup.
  }
}

export function toChatId(contactRef: string): string {
  return contactRef.includes("@") ? contactRef : `${contactRef.replace(/\D/g, "")}@c.us`;
}

export function resolveInboundContactRef(message: any): string {
  const candidates = [
    serializedJid(message?.from),
    serializedJid(message?.chatId),
    serializedJid(message?.sender?.id),
  ].filter((value): value is string => Boolean(value));
  return (
    candidates.find((value) => /^\d+@(c\.us|lid)$/i.test(value)) ??
    candidates[0] ??
    ""
  );
}

function serializedJid(value: unknown): string | null {
  if (typeof value === "string") return value.trim();
  if (value && typeof value === "object" && "_serialized" in value) {
    const serialized = (value as { _serialized?: unknown })._serialized;
    return typeof serialized === "string" ? serialized.trim() : null;
  }
  return null;
}

function assertOpenWaSendResult(result: unknown, kind: string): void {
  if (result instanceof Error) throw result;
  if (result === false || result === null || result === undefined) {
    throw new Error(`OpenWA rechazó el envío de ${kind}`);
  }
  if (
    typeof result === "string" &&
    /^(?:error\b|not a contact\b|not able to send\b)/i.test(result.trim())
  ) {
    throw new Error(result.slice(0, 500));
  }
}

function normalizeMessageType(type: string | undefined, mimetype: string | undefined): InboundEnvelope["type"] {
  if (type === "chat") return "text";
  if (type === "image" || mimetype?.startsWith("image/")) return "image";
  if (type === "ptt" || type === "audio" || mimetype?.startsWith("audio/")) return "audio";
  if (type === "document" || mimetype === "application/pdf") return "document";
  return "unknown";
}

function safeError(error: unknown): string {
  return error instanceof Error ? error.message.slice(0, 500) : String(error).slice(0, 500);
}

function isFatalRuntimeError(error: unknown): boolean {
  const code = typeof error === "object" && error !== null && "code" in error
    ? String(error.code)
    : "";
  return code === "EACCES" || code === "EPERM";
}

function extensionFor(mimeType: string): string {
  if (mimeType === "image/png") return "png";
  if (mimeType === "image/webp") return "webp";
  if (mimeType === "application/pdf") return "pdf";
  return "jpg";
}
