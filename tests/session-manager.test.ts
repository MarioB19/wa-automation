import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sessionConnectHttpResult } from "../apps/api/src/session-connect-response.js";
import {
  DEFAULT_OPENWA_CUSTOM_USER_AGENT,
  openWaCreateOptions,
  resolveInboundContactRef,
  SessionManager,
  toChatId,
} from "../apps/worker/src/session-manager.js";

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("OpenWA production startup", () => {
  it("passes the Chromium binary and a current user agent through OpenWA's Docker branch", () => {
    const options = openWaCreateOptions("vibe-wa-qa", "/app/data/sessions", {
      OPENWA_HEADLESS: "true",
      OPENWA_USE_CHROME: "true",
      PUPPETEER_EXECUTABLE_PATH: "/usr/bin/chromium",
    });

    expect(options.executablePath).toBe("/usr/bin/chromium");
    expect(options.sessionDataPath).toBe("/app/data/sessions");
    expect(options.useChrome).toBe(true);
    expect(options.inDocker).toBe(true);
    expect(options.customUserAgent).toBe(DEFAULT_OPENWA_CUSTOM_USER_AGENT);
    expect(options.customUserAgent).toContain("Chrome/151.0.0.0");
    expect(options.customUserAgent).not.toContain("WhatsApp/");
    expect(options.onError).toBe("THROW");
  });

  it("accepts a trimmed OPENWA_CUSTOM_USER_AGENT override", () => {
    const customUserAgent =
      "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36";
    const options = openWaCreateOptions("vibe-wa-qa", "/app/data/sessions", {
      OPENWA_CUSTOM_USER_AGENT: `  ${customUserAgent}  `,
    });

    expect(options.customUserAgent).toBe(customUserAgent);
  });

  it("rejects control characters in the custom user agent", () => {
    expect(() =>
      openWaCreateOptions("vibe-wa-qa", "/app/data/sessions", {
        OPENWA_CUSTOM_USER_AGENT: "Mozilla/5.0\nInjected: value",
      }),
    ).toThrow(/single line/);
  });

  it("rejects native WA_* variables before OpenWA can override typed options", () => {
    expect(() =>
      openWaCreateOptions("vibe-wa-qa", "/app/data/sessions", {
        WA_HEADLESS: "false",
      }),
    ).toThrow(/WA_HEADLESS/);
  });

  it("returns a failed session as an HTTP error instead of reporting connection started", async () => {
    const directory = mkdtempSync(join(tmpdir(), "vibe-openwa-"));
    temporaryDirectories.push(directory);
    const previousSessionDirectory = process.env.SESSION_DATA_DIR;
    process.env.SESSION_DATA_DIR = directory;
    const permissionError = Object.assign(
      new Error("EACCES: permission denied, mkdir '.node-persist'"),
      { code: "EACCES" },
    );
    const events = new EventEmitter();
    const session = new SessionManager(async () => ({
      ev: events,
      create: async () => {
        throw permissionError;
      },
    }));

    try {
      const snapshot = await session.connectOpenWa("vibe-wa-qa");
      const result = sessionConnectHttpResult(snapshot);

      expect(snapshot.status).toBe("error");
      expect(snapshot.lastError).toContain("EACCES");
      expect(result.status).toBe(502);
      expect(result.body).toMatchObject({ error: expect.stringContaining("EACCES") });
    } finally {
      await session.disconnect();
      if (previousSessionDirectory === undefined) delete process.env.SESSION_DATA_DIR;
      else process.env.SESSION_DATA_DIR = previousSessionDirectory;
    }
  });

  it("does not report ready when OpenWA fails to register the inbound listener", async () => {
    const directory = mkdtempSync(join(tmpdir(), "vibe-openwa-"));
    temporaryDirectories.push(directory);
    const previousSessionDirectory = process.env.SESSION_DATA_DIR;
    process.env.SESSION_DATA_DIR = directory;
    const events = new EventEmitter();
    const kill = vi.fn(async () => undefined);
    const session = new SessionManager(async () => ({
      ev: events,
      create: async () => ({
        onMessage: async () => false,
        onStateChanged: async () => true,
        isConnected: async () => true,
        sendText: async () => undefined,
        kill,
      }),
    }));

    try {
      const snapshot = await session.connectOpenWa("vibe-wa-qa");
      const result = sessionConnectHttpResult(snapshot);

      expect(snapshot.status).toBe("error");
      expect(snapshot.lastError).toContain("listener de mensajes entrantes");
      expect(result.status).toBe(502);
      expect(kill).toHaveBeenCalledOnce();
    } finally {
      await session.disconnect();
      if (previousSessionDirectory === undefined) delete process.env.SESSION_DATA_DIR;
      else process.env.SESSION_DATA_DIR = previousSessionDirectory;
    }
  });

  it("preserves the inbound chat JID so replies use the same addressing mode", () => {
    expect(
      resolveInboundContactRef({
        from: "12345678901234@lid",
        chatId: "12345678901234@lid",
        sender: { id: { _serialized: "5215551230549@c.us" } },
      }),
    ).toBe("12345678901234@lid");
    expect(resolveInboundContactRef({ from: "12345678901234@lid" })).toBe(
      "12345678901234@lid",
    );
    expect(toChatId("12345678901234@lid")).toBe("12345678901234@lid");
    expect(toChatId("5215551230549")).toBe("5215551230549@c.us");
  });

  it("rejects a provider-level false result instead of reporting a text as sent", async () => {
    const directory = mkdtempSync(join(tmpdir(), "vibe-openwa-"));
    temporaryDirectories.push(directory);
    const previousSessionDirectory = process.env.SESSION_DATA_DIR;
    process.env.SESSION_DATA_DIR = directory;
    const events = new EventEmitter();
    const session = new SessionManager(async () => ({
      ev: events,
      create: async () => ({
        onMessage: async () => true,
        onStateChanged: async () => true,
        isConnected: async () => true,
        sendText: async () => false,
        kill: async () => undefined,
      }),
    }));

    try {
      expect((await session.connectOpenWa("vibe-wa-qa")).status).toBe("ready");
      await expect(session.sendText("5215551230549", "hola")).rejects.toThrow(
        "OpenWA rechazó",
      );
    } finally {
      await session.disconnect();
      if (previousSessionDirectory === undefined) delete process.env.SESSION_DATA_DIR;
      else process.env.SESSION_DATA_DIR = previousSessionDirectory;
    }
  });
});
