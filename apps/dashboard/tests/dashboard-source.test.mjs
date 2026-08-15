import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("ships the operator console instead of starter UI", async () => {
  const page = await readFile(new URL("../app/page.tsx", import.meta.url), "utf8");
  const layout = await readFile(new URL("../app/layout.tsx", import.meta.url), "utf8");
  const consoleSource = await readFile(
    new URL("../app/operator-console.tsx", import.meta.url),
    "utf8",
  );

  assert.match(page, /OperatorConsole/);
  assert.match(layout, /Vibe Conversa · Sales Automation OS/);
  assert.match(consoleSource, /Bandeja de salida/);
  assert.match(consoleSource, /Constructor de flujos/);
  assert.match(consoleSource, /Vendedor conversacional/);
  assert.match(consoleSource, /Cualquier inbound/);
  assert.match(consoleSource, /gpt-5-nano/);
  assert.match(consoleSource, /\["payment", "Cobro"\]/);
  assert.match(consoleSource, /Cuenta para recibir transferencias/);
  assert.match(consoleSource, /CLABE de reemplazo/);
  assert.match(consoleSource, /destinationLast4/);
  assert.match(consoleSource, /clabeConfigured/);
  assert.match(consoleSource, /Quitar CLABE del flujo/);
  assert.match(consoleSource, /Configuración versionada/);
  assert.match(consoleSource, /if \(!\(await save\(\)\)\) return/);
  assert.match(consoleSource, /\[selected, draftVersion\]/);
  assert.doesNotMatch(consoleSource, /valor real se lee del entorno/);
  assert.doesNotMatch(consoleSource, /POC · M2 \+ M3/);
  assert.doesNotMatch(page, /SkeletonPreview/);
});
