#!/usr/bin/env node

import { basename, dirname, extname, resolve } from "node:path";
import { readFileSync, statSync, writeFileSync } from "node:fs";

const [command, ...argv] = process.argv.slice(2);
let options;
const baseUrl = String(process.env.VIBE_API_URL ?? "http://127.0.0.1:8787").replace(/\/$/, "");

try {
  options = parseOptions(argv);
  if (command === "export") await exportConfig();
  else if (command === "validate") await validateConfig();
  else if (command === "apply") await applyConfig();
  else if (command === "preflight") print(await request("/api/readiness"));
  else usage(1);
} catch (error) {
  process.stderr.write(`flow-config: ${safeMessage(error)}\n`);
  process.exitCode = 1;
}

async function exportConfig() {
  const selector = requiredOption("flow");
  const config = await request(`/api/flows/${encodeURIComponent(selector)}/export`);
  const output = options.get("out");
  if (!output || output === "-") return print(config);
  const target = resolve(output);
  writeFileSync(target, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  process.stdout.write(`Plantilla sanitizada guardada en ${target}\n`);
}

async function validateConfig() {
  const { config } = loadConfig();
  config.publish = false;
  config.dryRun = true;
  print(await request("/api/flows/validate", { method: "POST", body: config }));
}

async function applyConfig() {
  const { config, directory } = loadConfig();
  config.publish = options.has("publish");
  config.dryRun = options.has("dry-run");
  if (!config.dryRun) await uploadConfiguredAssets(config, directory);

  const validation = await request("/api/flows/validate", {
    method: "POST",
    body: config,
  });
  if (config.dryRun) return print(validation);
  print(await request("/api/flows/apply", { method: "POST", body: config }));
}

function loadConfig() {
  const filename = resolve(requiredOption("file"));
  const parsed = JSON.parse(readFileSync(filename, "utf8"));
  return {
    config: interpolateEnvironment(parsed),
    directory: dirname(filename),
  };
}

async function uploadConfiguredAssets(config, directory) {
  if (!config.assetFiles || typeof config.assetFiles !== "object") return;
  const assets = allAssets(config.flow?.assets);
  const byId = new Map(assets.map((asset) => [asset.id, asset]));
  for (const [assetId, source] of Object.entries(config.assetFiles)) {
    if (source === null || source === "") continue;
    if (typeof source !== "string") throw new Error(`assetFiles.${assetId} must be a path or null`);
    const asset = byId.get(assetId);
    if (!asset) throw new Error(`assetFiles references unknown asset ${assetId}`);
    const path = resolve(directory, source);
    if (!statSync(path).isFile()) throw new Error(`Asset is not a file: ${source}`);
    const filename = basename(path);
    const response = await request("/api/assets", {
      method: "POST",
      headers: {
        "content-type": mimeType(filename, asset.kind),
        "x-filename": filename,
        "x-asset-kind": asset.kind,
      },
      rawBody: readFileSync(path),
    });
    asset.path = response.path;
    asset.filename = response.filename;
  }
}

function allAssets(groups) {
  if (!groups || typeof groups !== "object") return [];
  return [
    ...(groups.afterGate1 ?? []),
    ...(groups.afterGate2 ?? []),
    ...(groups.deliveryBundle ?? []),
    ...(groups.postReceipt ?? []),
  ];
}

function mimeType(filename, kind) {
  const extension = extname(filename).toLowerCase();
  const known = {
    ".mp3": "audio/mpeg",
    ".m4a": "audio/mp4",
    ".ogg": "audio/ogg",
    ".wav": "audio/wav",
    ".aac": "audio/aac",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".png": "image/png",
    ".webp": "image/webp",
    ".pdf": "application/pdf",
  };
  const value = known[extension];
  if (!value) throw new Error(`Unsupported ${kind} extension: ${extension || "none"}`);
  return value;
}

function interpolateEnvironment(value) {
  if (Array.isArray(value)) return value.map(interpolateEnvironment);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, interpolateEnvironment(item)]),
    );
  }
  if (typeof value !== "string") return value;
  return value.replace(/\$\{([A-Z_][A-Z0-9_]*)}/g, (_match, name) => {
    const replacement = process.env[name];
    if (replacement === undefined) throw new Error(`Missing environment variable ${name}`);
    return replacement;
  });
}

async function request(path, options = {}) {
  const headers = { accept: "application/json", ...(options.headers ?? {}) };
  const user = process.env.VIBE_API_USER;
  const password = process.env.VIBE_API_PASSWORD;
  if (Boolean(user) !== Boolean(password)) {
    throw new Error("Set both VIBE_API_USER and VIBE_API_PASSWORD, or neither for local use");
  }
  if (user && password) {
    headers.authorization = `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}`;
  }
  let body;
  if (options.rawBody !== undefined) body = options.rawBody;
  else if (options.body !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(options.body);
  }
  const response = await fetch(`${baseUrl}${path}`, {
    method: options.method ?? "GET",
    headers,
    ...(body !== undefined ? { body } : {}),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.error ?? `API returned HTTP ${response.status}`);
  return payload;
}

function parseOptions(args) {
  const parsed = new Map();
  for (let index = 0; index < args.length; index += 1) {
    const item = args[index];
    if (!item?.startsWith("--")) throw new Error(`Unexpected argument ${item}`);
    const name = item.slice(2);
    if (["publish", "dry-run"].includes(name)) parsed.set(name, true);
    else {
      const value = args[index + 1];
      if (!value || value.startsWith("--")) throw new Error(`Missing value for --${name}`);
      parsed.set(name, value);
      index += 1;
    }
  }
  return parsed;
}

function requiredOption(name) {
  const value = options.get(name);
  if (typeof value !== "string" || !value) throw new Error(`Missing --${name}`);
  return value;
}

function print(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function safeMessage(error) {
  return error instanceof Error ? error.message.slice(0, 500) : String(error).slice(0, 500);
}

function usage(exitCode) {
  process.stderr.write(`Usage:
  node scripts/flow-config.mjs export --flow <id-or-slug> [--out flow.json]
  node scripts/flow-config.mjs validate --file <flow.json>
  node scripts/flow-config.mjs apply --file <flow.json> [--dry-run] [--publish]
  node scripts/flow-config.mjs preflight

Environment:
  VIBE_API_URL       API base URL (default http://127.0.0.1:8787)
  VIBE_API_USER      Basic-auth user for production (optional locally)
  VIBE_API_PASSWORD  Basic-auth password; never pass it as a CLI argument
`);
  process.exitCode = exitCode;
}
