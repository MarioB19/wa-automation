import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  applyFlowConfig,
  exportFlowConfig,
  FlowConfigConflictError,
  validateFlowConfig,
} from "../apps/api/src/flow-config.js";
import { Store } from "../apps/api/src/store.js";
import type { FlowDefinition } from "../apps/api/src/types.js";

const temporaryDirectories: string[] = [];
const TEST_CLABE = "032180000118359719";

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("flow config API service", () => {
  it("exports a portable template without the stored CLABE or server asset paths", () => {
    const { store, assetRoot } = configuredStore();
    const flow = store.listFlows()[0]!;

    const exported = exportFlowConfig(store, flow.slug) as any;
    const serialized = JSON.stringify(exported);

    expect(exported.configVersion).toBe(1);
    expect(exported.flowId).toBe(flow.id);
    expect(exported.flow.payment.clabe).toBe("");
    expect(exported.flow.payment.clabeConfigured).toBe(true);
    expect(exported.flow.payment.destinationLast4).toBe("9719");
    expect(serialized).not.toContain(TEST_CLABE);
    expect(serialized).not.toContain(assetRoot);
    expect(
      exported.flow.assets.deliveryBundle.every((asset: { path: string }) => asset.path === ""),
    ).toBe(true);
    store.close();
  });

  it("drops unknown legacy fields from top-level and AI config during export", () => {
    const { store, assetRoot } = configuredStore();
    const flow = store.listFlows()[0]!;
    const draft = store.getFlow(flow.id, "draft")!;
    const legacyDefinition = draft.definition as FlowDefinitionWithLegacySecrets;
    legacyDefinition.apiKey = "legacy-top-level-secret";
    legacyDefinition.ai!.openaiApiKey = "legacy-ai-secret";
    store.saveFlowDraft(flow.id, legacyDefinition);

    const exported = exportFlowConfig(store, flow.id) as any;
    const serialized = JSON.stringify(exported);

    expect(serialized).not.toContain("legacy-top-level-secret");
    expect(serialized).not.toContain("legacy-ai-secret");
    expect(exported.flow.apiKey).toBeUndefined();
    expect(exported.flow.ai.openaiApiKey).toBeUndefined();
    expect(exported.flow.ai.sellerModel).toBe(draft.definition.ai!.sellerModel);
    expect(JSON.stringify(exported)).not.toContain(assetRoot);
    store.close();
  });

  it("applies by slug idempotently and preserves write-only payment and asset values", () => {
    const { store, assetRoot } = configuredStore();
    const flow = store.listFlows()[0]!;
    const config = exportFlowConfig(store, flow.slug) as any;
    config.flow.copy.gate1 = "Copy gestionado por API";
    config.flow.apiKey = "secret-that-must-be-dropped";
    config.flow.ai.openaiApiKey = "another-secret-that-must-be-dropped";

    const first = applyFlowConfig(store, config, assetRoot);
    const second = applyFlowConfig(store, config, assetRoot);
    const saved = store.getFlow(flow.id, "draft")!;

    expect(first.changed).toBe(true);
    expect(first.saved).toBe(true);
    expect(first.published).toBe(false);
    expect(second.changed).toBe(false);
    expect(second.saved).toBe(false);
    expect(second.draftVersion).toBe(first.draftVersion);
    expect(saved.definition.payment.clabe).toBe(TEST_CLABE);
    expect(saved.definition.assets.afterGate1[0]!.path).toContain(assetRoot);
    expect(JSON.stringify(first)).not.toContain(TEST_CLABE);
    expect(JSON.stringify(saved.definition)).not.toContain("secret-that-must-be-dropped");
    expect(JSON.stringify(exportFlowConfig(store, flow.id))).not.toContain("secret-that-must-be-dropped");
    store.close();
  });

  it("allows an idempotent retry with a stale version but rejects a different stale update", () => {
    const { store, assetRoot } = configuredStore();
    const flow = store.listFlows()[0]!;
    const config = exportFlowConfig(store, flow.slug) as any;
    config.flow.copy.gate1 = "Primera actualización";
    applyFlowConfig(store, config, assetRoot);

    expect(() => applyFlowConfig(store, config, assetRoot)).not.toThrow();
    config.flow.copy.gate1 = "Actualización competidora";
    expect(() => applyFlowConfig(store, config, assetRoot)).toThrow(FlowConfigConflictError);
    store.close();
  });

  it("validates without mutating and blocks publish until its flow preflight passes", () => {
    const { store, directory, assetRoot } = testStore();
    const flow = store.listFlows()[0]!;
    const config = exportFlowConfig(store, flow.id) as any;
    config.flow.copy.gate1 = "Cambio que sólo se valida";

    const validation = validateFlowConfig(store, config, assetRoot);
    expect(validation.changed).toBe(true);
    expect(validation.saved).toBe(false);
    expect(store.getFlow(flow.id, "draft")!.definition.copy.gate1).not.toBe(
      "Cambio que sólo se valida",
    );

    config.publish = true;
    expect(() => applyFlowConfig(store, config, assetRoot)).toThrow(
      "Upload all 9 required assets",
    );
    expect(store.getFlow(flow.id, "draft")!.definition.copy.gate1).not.toBe(
      "Cambio que sólo se valida",
    );
    store.close();
    expect(directory).toBeTruthy();
  });

  it("can save a new flow as draft and publish it only after preflight", () => {
    const { store, assetRoot } = configuredStore();
    const source = store.listFlows()[0]!;
    const config = exportFlowConfig(store, source.id) as any;
    delete config.flowId;
    delete config.expectedDraftVersion;
    config.flow.name = "Segundo experimento";
    config.flow.slug = "segundo-experimento";
    config.flow.isDefault = false;
    config.flow.payment = {
      bank: "Banco prueba",
      holder: "Titular prueba",
      clabe: TEST_CLABE,
      destinationLast4: "9719",
    };
    const sourceDraft = store.getFlow(source.id, "draft")!;
    for (const asset of allAssets(config.flow)) {
      const existing = allAssets(sourceDraft.definition).find((item) => item.id === asset.id)!;
      asset.path = existing.path;
      asset.filename = existing.filename;
    }

    const draft = applyFlowConfig(store, config, assetRoot);
    const retry = applyFlowConfig(store, config, assetRoot);
    expect(draft.saved).toBe(true);
    expect(draft.activeVersion).toBe(0);
    expect(retry.saved).toBe(false);
    expect(store.getFlow(draft.id!, "active")).toBeNull();

    config.publish = true;
    const published = applyFlowConfig(store, config, assetRoot);
    expect(published.preflight.readyToPublish).toBe(true);
    expect(published.published).toBe(true);
    expect(published.activeVersion).toBe(published.draftVersion);
    expect(JSON.stringify(published)).not.toContain(TEST_CLABE);
    store.close();
  });
});

type FlowDefinitionWithLegacySecrets = FlowDefinition & {
  apiKey?: string;
  ai?: NonNullable<FlowDefinition["ai"]> & { openaiApiKey?: string };
};

function configuredStore() {
  const fixture = testStore();
  mkdirSync(fixture.assetRoot, { recursive: true });
  const flow = fixture.store.listFlows()[0]!;
  const draft = fixture.store.getFlow(flow.id, "draft")!;
  draft.definition.payment = {
    bank: "Banco prueba",
    holder: "Titular prueba",
    clabe: TEST_CLABE,
    destinationLast4: "9719",
  };
  for (const asset of allAssets(draft.definition)) {
    const extension = asset.kind === "document" ? ".pdf" : asset.kind === "image" ? ".webp" : ".mp3";
    const path = join(fixture.assetRoot, `${asset.id}${extension}`);
    writeFileSync(path, Buffer.from(asset.id));
    asset.path = path;
    asset.filename = `${asset.id}${extension}`;
  }
  fixture.store.saveFlowDraft(flow.id, draft.definition);
  fixture.store.publishFlow(flow.id);
  return fixture;
}

function testStore() {
  const directory = mkdtempSync(join(tmpdir(), "vibe-flow-config-test-"));
  temporaryDirectories.push(directory);
  return {
    directory,
    assetRoot: join(directory, "assets"),
    store: new Store(join(directory, "test.sqlite"), join(directory, "test.key")),
  };
}

function allAssets(flow: any): any[] {
  return [
    ...flow.assets.afterGate1,
    ...flow.assets.afterGate2,
    ...flow.assets.deliveryBundle,
    ...flow.assets.postReceipt,
  ];
}
