import process from "node:process";

const rawUrl = process.env.APP_URL ?? process.argv.find((value) => value.startsWith("http"));
const baseUrl = (rawUrl ?? "http://127.0.0.1:8787").replace(/\/$/, "");
const authUser = process.env.APP_AUTH_USER?.trim() ?? "";
const authPassword = process.env.APP_AUTH_PASSWORD ?? "";
const headers = authUser && authPassword
  ? { authorization: `Basic ${Buffer.from(`${authUser}:${authPassword}`).toString("base64")}` }
  : {};

try {
  const [health, readiness] = await Promise.all([
    getJson("/api/health"),
    getJson("/api/readiness"),
  ]);

  console.log(`Vibe Conversa preflight · ${baseUrl}`);
  console.log(`Proceso: ${health.ok ? "PASS" : "FAIL"} · SQLite: ${health.database}`);
  for (const item of readiness.checks) {
    console.log(`${item.status === "pass" ? "PASS" : "PEND"} [${item.phase}] ${item.label}: ${item.detail}`);
  }
  console.log(`Servidor listo: ${readiness.serverReady ? "SÍ" : "NO"}`);
  console.log(`E2E con teléfono listo: ${readiness.phoneReady ? "SÍ" : "NO"}`);

  if (!health.ok || !readiness.serverReady) process.exitCode = 1;
} catch (error) {
  console.error(`FAIL: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}

async function getJson(path) {
  const response = await fetch(`${baseUrl}${path}`, { headers, signal: AbortSignal.timeout(10_000) });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`${path} respondió HTTP ${response.status}`);
  return body;
}
