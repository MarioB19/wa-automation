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
  assert.doesNotMatch(consoleSource, /POC · M2 \+ M3/);
  assert.doesNotMatch(page, /SkeletonPreview/);
});
