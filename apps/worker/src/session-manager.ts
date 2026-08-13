import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type { InboundEnvelope, SessionStatus } from "../../api/src/types.js";

interface WaClient {
  onMessage(handler: (message: any) => Promise<void> | void): void;
  onStateChanged?(handler: (state: string) => Promise<void> | void): void;
  sendText(to: string, body: string): Promise<unknown>;
  sendFile?(to: string, path: string, filename: string, caption?: string): Promise<unknown>;
  decryptMedia?(message: unknown): Promise<string>;
  kill?(): Promise<void>;
  logout?(): Promise<void>;
}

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
  private snapshot: SessionSnapshot = {
    provider: "simulator",
    status: "idle",
    sessionId: process.env.OPENWA_SESSION_ID ?? "vibe-wa-qa",
    qrDataUrl: null,
    lastError: null,
    lastReadyAt: null,
    updatedAt: Date.now(),
  };

  getSnapshot(): SessionSnapshot {
    return { ...this.snapshot };
  }

  onInbound(handler: (input: InboundEnvelope) => Promise<void>): void {
    this.inboundHandler = handler;
  }

  setContactAuthorizer(authorizer: (contactRef: string) => boolean): void {
    this.contactAuthorizer = authorizer;
  }

  useSimulator(sessionId = "simulator"): SessionSnapshot {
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

  async connectOpenWa(sessionId: string): Promise<SessionSnapshot> {
    if (this.snapshot.status === "starting" || this.snapshot.status === "qr") {
      return this.getSnapshot();
    }
    await this.disconnect();
    this.setSnapshot({
      provider: "openwa",
      status: "starting",
      sessionId,
      qrDataUrl: null,
      lastError: null,
    });

    const sessionDataPath = resolve(process.env.SESSION_DATA_DIR ?? "./data/sessions");
    mkdirSync(sessionDataPath, { recursive: true });

    try {
      const module: any = await import("@open-wa/wa-automate");
      const create = module.create ?? module.default?.create;
      const ev = module.ev ?? module.default?.ev;
      if (typeof create !== "function") throw new Error("OpenWA create() unavailable");

      const qrListener = (data: unknown, emittedSessionId: string) => {
        if (emittedSessionId !== sessionId || typeof data !== "string") return;
        const qrDataUrl = data.startsWith("data:image")
          ? data
          : `data:image/png;base64,${data}`;
        this.setSnapshot({ status: "qr", qrDataUrl });
      };
      ev?.on?.(`qr.${sessionId}`, qrListener);

      this.client = await create({
        sessionId,
        sessionDataPath,
        multiDevice: true,
        headless: process.env.OPENWA_HEADLESS !== "false",
        useChrome: process.env.OPENWA_USE_CHROME !== "false",
        authTimeout: 0,
        qrTimeout: 0,
        killProcessOnBrowserClose: false,
        logConsole: false,
        popup: false,
      });

      this.client?.onMessage(async (message: any) => {
        if (!this.inboundHandler || message?.fromMe || message?.isGroupMsg) return;
        const type = normalizeMessageType(message?.type, message?.mimetype);
        const body = String(message?.body ?? message?.caption ?? "").trim();
        const contactRef = String(message?.from ?? "");
        const media =
          (type === "image" || type === "document") && this.contactAuthorizer(contactRef)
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

      this.client?.onStateChanged?.((state: string) => {
        const normalized = state.toLocaleLowerCase();
        if (normalized.includes("connected")) {
          this.setSnapshot({ status: "ready", qrDataUrl: null, lastReadyAt: Date.now() });
        } else if (
          normalized.includes("unpaired") ||
          normalized.includes("conflict") ||
          normalized.includes("disconnected")
        ) {
          this.setSnapshot({ status: "disconnected" });
        }
      });

      this.setSnapshot({ status: "ready", qrDataUrl: null, lastReadyAt: Date.now() });
    } catch (error) {
      this.client = null;
      this.setSnapshot({ status: "error", lastError: safeError(error) });
    }
    return this.getSnapshot();
  }

  async disconnect(): Promise<SessionSnapshot> {
    const client = this.client;
    this.client = null;
    if (client) {
      try {
        await client.kill?.();
      } catch {
        // Local teardown is best-effort.
      }
    }
    this.setSnapshot({ status: "idle", qrDataUrl: null });
    return this.getSnapshot();
  }

  async logout(): Promise<SessionSnapshot> {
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
    await this.client?.sendText(toChatId(contactRef), body);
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
    await this.client.sendFile(toChatId(contactRef), path, filename, caption);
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
      if (bytes.length === 0 || bytes.length > 20 * 1024 * 1024) return null;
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
}

function toChatId(contactRef: string): string {
  return contactRef.includes("@") ? contactRef : `${contactRef.replace(/\D/g, "")}@c.us`;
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

function extensionFor(mimeType: string): string {
  if (mimeType === "image/png") return "png";
  if (mimeType === "image/webp") return "webp";
  if (mimeType === "application/pdf") return "pdf";
  return "jpg";
}
