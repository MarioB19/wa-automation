import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { sessionConnectHttpResult } from "../apps/api/src/session-connect-response.js";
import {
  openWaCreateOptions,
  SessionManager,
} from "../apps/worker/src/session-manager.js";

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("OpenWA production startup", () => {
  it("passes the configured Chromium binary explicitly to bypass node-persist discovery", () => {
    const options = openWaCreateOptions("vibe-wa-qa", "/app/data/sessions", {
      OPENWA_HEADLESS: "true",
      OPENWA_USE_CHROME: "true",
      PUPPETEER_EXECUTABLE_PATH: "/usr/bin/chromium",
    });

    expect(options.executablePath).toBe("/usr/bin/chromium");
    expect(options.sessionDataPath).toBe("/app/data/sessions");
    expect(options.useChrome).toBe(true);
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
});
