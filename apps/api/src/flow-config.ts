import { accessSync, constants, statSync } from "node:fs";
import { resolve, sep } from "node:path";
import { withFlowDefaults } from "./default-flow.js";
import {
  containsRawClabe,
  isCompletePaymentProfile,
  mergePaymentEditorInput,
  paymentEditorView,
  paymentTemplateValidationErrors,
  paymentValidationErrors,
} from "./payment-profile.js";
import type { Store } from "./store.js";
import type { FlowAsset, FlowDefinition } from "./types.js";

export interface FlowConfigCheck {
  id: "activation_rules" | "flow_assets" | "payment" | "payment_template";
  status: "pass" | "pending";
  detail: string;
}

export interface FlowConfigPreflight {
  readyToPublish: boolean;
  checks: FlowConfigCheck[];
}

export interface FlowConfigApplyResult {
  id: string | null;
  slug: string;
  changed: boolean;
  saved: boolean;
  published: boolean;
  draftVersion: number;
  activeVersion: number;
  preflight: FlowConfigPreflight;
}

type FlowConfigEnvelope = {
  configVersion: 1;
  flowId?: string;
  expectedDraftVersion?: number;
  flow: unknown;
  publish?: boolean;
  dryRun?: boolean;
};

type ExistingFlow = {
  id: string;
  draftVersion: number;
  activeVersion: number;
  definition: FlowDefinition;
};

export class FlowConfigConflictError extends Error {}

/**
 * Creates a portable, write-only-safe template. Server paths and the stored
 * CLABE are intentionally absent. Applying this template back to the same flow
 * preserves both unless replacements are supplied.
 */
export function exportFlowConfig(store: Store, selector: string): unknown {
  const summary = store
    .listFlows()
    .find((item) => item.id === selector || item.slug === selector);
  if (!summary) throw new Error("Flow not found");
  const draft = store.getFlow(summary.id, "draft");
  if (!draft) throw new Error("Flow draft not found");

  return {
    configVersion: 1,
    flowId: summary.id,
    expectedDraftVersion: summary.draftVersion,
    publish: false,
    flow: sanitizeFlowDefinition(draft.definition),
    assetFiles: Object.fromEntries(allAssets(draft.definition).map((asset) => [asset.id, null])),
  };
}

/** Validate an apply envelope without writing anything. */
export function validateFlowConfig(
  store: Store,
  input: unknown,
  assetRoot = resolve("./data/assets"),
): FlowConfigApplyResult {
  const prepared = prepare(store, input, assetRoot);
  return resultFor(prepared, false, false);
}

/**
 * Upserts by flowId (when present) or slug. Repeating the same desired state
 * does not create another version and does not republish it.
 */
export function applyFlowConfig(
  store: Store,
  input: unknown,
  assetRoot = resolve("./data/assets"),
): FlowConfigApplyResult {
  const prepared = prepare(store, input, assetRoot);
  const { envelope, existing, desired, preflight, changed } = prepared;
  const wantsPublish = envelope.publish === true;

  if (wantsPublish && !preflight.readyToPublish) {
    const first = preflight.checks.find((check) => check.status !== "pass");
    throw new Error(first?.detail ?? "Flow preflight is incomplete");
  }
  if (envelope.dryRun === true) return resultFor(prepared, false, false);

  let id = existing?.id ?? null;
  let saved = false;
  if (!existing) {
    id = store.createFlowDraft(desired);
    saved = true;
  } else if (changed) {
    store.saveFlowDraft(existing.id, desired);
    saved = true;
  }

  if (!id) throw new Error("Flow could not be resolved");
  let summary = store.listFlows().find((item) => item.id === id);
  if (!summary) throw new Error("Flow could not be loaded after saving");

  let published = false;
  if (wantsPublish && summary.activeVersion !== summary.draftVersion) {
    store.publishFlow(id);
    published = true;
    summary = store.listFlows().find((item) => item.id === id);
    if (!summary) throw new Error("Flow could not be loaded after publishing");
  }

  return {
    id,
    slug: desired.slug,
    changed,
    saved,
    published,
    draftVersion: summary.draftVersion,
    activeVersion: summary.activeVersion,
    preflight,
  };
}

export function validateFlowDefinition(
  input: unknown,
  existing?: FlowDefinition,
  assetRoot = resolve("./data/assets"),
): FlowDefinition {
  if (!isRecord(input) || input.schemaVersion !== 1) {
    throw new Error("Invalid flow definition: schemaVersion must be 1");
  }
  const name = requiredText(input.name, "name", 160);
  const slug = requiredText(input.slug, "slug", 120);
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) {
    throw new Error("Flow slug must use lowercase letters, numbers and hyphens");
  }
  const product = requiredText(input.product, "product", 160);
  if (typeof input.enabled !== "boolean" || typeof input.isDefault !== "boolean") {
    throw new Error("Flow enabled and isDefault must be booleans");
  }
  if (!Array.isArray(input.activationRules) || !isRecord(input.copy) || !isRecord(input.assets)) {
    throw new Error("Flow definition is incomplete");
  }
  const activationRules = input.activationRules.map((rule, index) => {
    if (!isRecord(rule)) throw new Error(`Activation rule ${index + 1} is invalid`);
    const id = requiredText(rule.id, `activationRules[${index}].id`, 100);
    const mode = String(rule.mode ?? "");
    if (!["contains", "exact", "starts_with", "regex"].includes(mode)) {
      throw new Error(`Activation rule ${index + 1} has an invalid mode`);
    }
    const value = requiredText(rule.value, `activationRules[${index}].value`, 500);
    if (typeof rule.enabled !== "boolean") {
      throw new Error(`Activation rule ${index + 1} enabled must be boolean`);
    }
    if (mode === "regex") {
      try {
        new RegExp(value, "i");
      } catch {
        throw new Error(`Activation rule ${index + 1} contains an invalid regular expression`);
      }
    }
    return {
      id,
      mode: mode as FlowDefinition["activationRules"][number]["mode"],
      value,
      enabled: rule.enabled,
    };
  });

  const copyFields = [
    "gate1",
    "gate2",
    "gate3",
    "remarketing1",
    "remarketing2",
    "receiptRetry",
    "receiptConflict",
    "postReceiptSuccess",
    "paymentInstructions",
  ] as const;
  const copy = Object.fromEntries(
    copyFields.map((field) => [field, requiredText(input.copy[field], `copy.${field}`, 8_000)]),
  ) as FlowDefinition["copy"];

  if (!isRecord(input.timing)) throw new Error("Flow timing is incomplete");
  const paymentDelayMinutes = finiteNumber(input.timing.paymentDelayMinutes, "paymentDelayMinutes");
  const remarketing1Hours = finiteNumber(input.timing.remarketing1Hours, "remarketing1Hours");
  const remarketing2Hours = finiteNumber(input.timing.remarketing2Hours, "remarketing2Hours");
  if (
    paymentDelayMinutes < 0 ||
    paymentDelayMinutes > 1_440 ||
    remarketing1Hours <= 0 ||
    remarketing1Hours > 168 ||
    remarketing2Hours <= remarketing1Hours ||
    remarketing2Hours > 720
  ) {
    throw new Error("Flow timing is outside the supported range");
  }

  const assets = normalizeAssets(input.assets, existing?.assets);
  validateRequiredAssets(assets);
  const absoluteRoot = resolve(assetRoot);
  for (const asset of allAssetsFromGroups(assets)) {
    if (!asset.path) continue;
    const target = resolve(asset.path);
    if (!target.startsWith(`${absoluteRoot}${sep}`)) {
      throw new Error("Flow assets must live inside the private asset directory");
    }
  }

  const paymentInput = isRecord(input.payment) ? input.payment : undefined;
  const payment = paymentInput
    ? mergePaymentEditorInput(paymentInput, existing?.payment)
    : existing?.payment ?? { bank: "", holder: "", clabe: "", destinationLast4: "" };
  const paymentErrors = paymentValidationErrors(payment);
  if (paymentErrors.length > 0) throw new Error(paymentErrors[0]);
  const paymentInstructions = copy.paymentInstructions;
  const templateErrors = paymentTemplateValidationErrors(paymentInstructions, false);
  if (templateErrors.length > 0) throw new Error(templateErrors[0]);
  if (Object.values(copy).some((value) => containsRawClabe(value))) {
    throw new Error("Usa {{CLABE}}; no escribas una CLABE completa dentro de los mensajes");
  }

  if (!isRecord(input.receipt)) throw new Error("Flow receipt configuration is incomplete");
  const approvalConfidence = finiteNumber(
    input.receipt.approvalConfidence,
    "receipt.approvalConfidence",
  );
  if (input.ai !== undefined && !isRecord(input.ai)) {
    throw new Error("Flow AI configuration is invalid");
  }
  const defaulted = withFlowDefaults({
    schemaVersion: 1,
    name,
    slug,
    product,
    enabled: input.enabled,
    isDefault: input.isDefault,
    activationRules,
    copy,
    assets,
    timing: { paymentDelayMinutes, remarketing1Hours, remarketing2Hours },
    payment,
    receipt: { approvalConfidence },
    ...(isRecord(input.ai) ? { ai: input.ai as NonNullable<FlowDefinition["ai"]> } : {}),
  });
  const candidate: FlowDefinition = {
    ...defaulted,
    ai: {
      sellerEnabled: defaulted.ai!.sellerEnabled,
      sellerModel: defaulted.ai!.sellerModel,
      sellerInstructions: defaulted.ai!.sellerInstructions,
      knowledgeBase: defaulted.ai!.knowledgeBase,
      maxReplyCharacters: defaulted.ai!.maxReplyCharacters,
      receiptEnabled: defaulted.ai!.receiptEnabled,
      receiptModel: defaulted.ai!.receiptModel,
    },
  };
  if (
    !Number.isFinite(candidate.receipt.approvalConfidence) ||
    candidate.receipt.approvalConfidence < 0 ||
    candidate.receipt.approvalConfidence > 1
  ) {
    throw new Error("Receipt approvalConfidence must be between 0 and 1");
  }
  if (
    !candidate.ai ||
    typeof candidate.ai.sellerEnabled !== "boolean" ||
    typeof candidate.ai.receiptEnabled !== "boolean" ||
    !Number.isInteger(candidate.ai.maxReplyCharacters) ||
    candidate.ai.maxReplyCharacters < 80 ||
    candidate.ai.maxReplyCharacters > 4_000
  ) {
    throw new Error("Flow AI configuration is invalid");
  }
  requiredText(candidate.ai.sellerModel, "ai.sellerModel", 100);
  requiredText(candidate.ai.receiptModel, "ai.receiptModel", 100);
  requiredText(candidate.ai.sellerInstructions, "ai.sellerInstructions", 8_000);
  requiredText(candidate.ai.knowledgeBase, "ai.knowledgeBase", 40_000);
  return candidate;
}

export function flowConfigPreflight(
  flow: FlowDefinition,
  assetRoot = resolve("./data/assets"),
): FlowConfigPreflight {
  if (!flow.enabled) return { readyToPublish: true, checks: [] };
  const activatorsReady = flow.activationRules.some((rule) => rule.enabled && rule.value.trim());
  const requiredAssets = requiredFlowAssets(flow);
  const assetsReady = requiredAssets.length === 9 && requiredAssets.every(
    (asset) => asset.path && isReadableAsset(asset.path, assetRoot),
  );
  const paymentReady = isCompletePaymentProfile(flow.payment) &&
    paymentValidationErrors(flow.payment).length === 0;
  const templateReady = paymentTemplateValidationErrors(
    flow.copy.paymentInstructions,
    true,
  ).length === 0;
  const checks: FlowConfigCheck[] = [
    {
      id: "activation_rules",
      status: activatorsReady ? "pass" : "pending",
      detail: activatorsReady
        ? "At least one activation rule is enabled."
        : "Enable at least one non-empty activation rule before publishing.",
    },
    {
      id: "flow_assets",
      status: assetsReady ? "pass" : "pending",
      detail: assetsReady
        ? "All 9 required assets are readable."
        : "Upload all 9 required assets before publishing an enabled flow.",
    },
    {
      id: "payment",
      status: paymentReady ? "pass" : "pending",
      detail: paymentReady
        ? "The payment profile is complete."
        : "Provide bank, holder and a valid CLABE before publishing.",
    },
    {
      id: "payment_template",
      status: templateReady ? "pass" : "pending",
      detail: templateReady
        ? "The payment template contains the required placeholders."
        : "The payment message must contain {{BANK}}, {{HOLDER}} and {{CLABE}}.",
    },
  ];
  return {
    readyToPublish: checks.every((check) => check.status === "pass"),
    checks,
  };
}

export function sanitizeFlowDefinition(flow: FlowDefinition): unknown {
  const ai = flow.ai
    ? {
        sellerEnabled: flow.ai.sellerEnabled,
        sellerModel: flow.ai.sellerModel,
        sellerInstructions: flow.ai.sellerInstructions,
        knowledgeBase: flow.ai.knowledgeBase,
        maxReplyCharacters: flow.ai.maxReplyCharacters,
        receiptEnabled: flow.ai.receiptEnabled,
        receiptModel: flow.ai.receiptModel,
      }
    : undefined;
  return {
    schemaVersion: flow.schemaVersion,
    name: flow.name,
    slug: flow.slug,
    product: flow.product,
    enabled: flow.enabled,
    isDefault: flow.isDefault,
    activationRules: flow.activationRules.map((rule) => ({
      id: rule.id,
      mode: rule.mode,
      value: rule.value,
      enabled: rule.enabled,
    })),
    copy: {
      gate1: flow.copy.gate1,
      gate2: flow.copy.gate2,
      gate3: flow.copy.gate3,
      remarketing1: flow.copy.remarketing1,
      remarketing2: flow.copy.remarketing2,
      receiptRetry: flow.copy.receiptRetry,
      receiptConflict: flow.copy.receiptConflict,
      postReceiptSuccess: flow.copy.postReceiptSuccess,
      paymentInstructions: flow.copy.paymentInstructions,
    },
    payment: paymentEditorView(flow.payment),
    timing: {
      paymentDelayMinutes: flow.timing.paymentDelayMinutes,
      remarketing1Hours: flow.timing.remarketing1Hours,
      remarketing2Hours: flow.timing.remarketing2Hours,
    },
    receipt: {
      approvalConfidence: flow.receipt.approvalConfidence,
    },
    ...(ai ? { ai } : {}),
    assets: {
      afterGate1: flow.assets.afterGate1.map(sanitizeAssetForExport),
      afterGate2: flow.assets.afterGate2.map(sanitizeAssetForExport),
      deliveryBundle: flow.assets.deliveryBundle.map(sanitizeAssetForExport),
      postReceipt: flow.assets.postReceipt.map(sanitizeAssetForExport),
    },
  };
}

function sanitizeAssetForExport(asset: FlowAsset): FlowAsset {
  return {
    id: asset.id,
    label: asset.label,
    kind: asset.kind,
    path: "",
    ...(asset.filename ? { filename: asset.filename } : {}),
  };
}

function prepare(store: Store, input: unknown, assetRoot: string) {
  const envelope = parseEnvelope(input);
  const existing = resolveExisting(store, envelope);
  const desired = validateFlowDefinition(envelope.flow, existing?.definition, assetRoot);
  const duplicateSlug = store
    .listFlows()
    .find((item) => item.slug === desired.slug && item.id !== existing?.id);
  if (duplicateSlug) throw new FlowConfigConflictError("Another flow already uses this slug");
  const changed = !existing || !sameDefinition(existing.definition, desired);
  if (
    changed &&
    envelope.expectedDraftVersion !== undefined &&
    existing?.draftVersion !== envelope.expectedDraftVersion
  ) {
    throw new FlowConfigConflictError(
      `Draft version changed: expected ${envelope.expectedDraftVersion}, current ${existing?.draftVersion ?? "new"}`,
    );
  }
  return {
    envelope,
    existing,
    desired,
    changed,
    preflight: flowConfigPreflight(desired, assetRoot),
  };
}

function resultFor(
  prepared: ReturnType<typeof prepare>,
  saved: boolean,
  published: boolean,
): FlowConfigApplyResult {
  return {
    id: prepared.existing?.id ?? null,
    slug: prepared.desired.slug,
    changed: prepared.changed,
    saved,
    published,
    draftVersion: prepared.existing?.draftVersion ?? 0,
    activeVersion: prepared.existing?.activeVersion ?? 0,
    preflight: prepared.preflight,
  };
}

function parseEnvelope(input: unknown): FlowConfigEnvelope {
  if (!isRecord(input) || input.configVersion !== 1 || !isRecord(input.flow)) {
    throw new Error("Invalid flow config envelope: configVersion must be 1");
  }
  if (input.flowId !== undefined && typeof input.flowId !== "string") {
    throw new Error("flowId must be a string");
  }
  if (
    input.expectedDraftVersion !== undefined &&
    (!Number.isInteger(input.expectedDraftVersion) || Number(input.expectedDraftVersion) < 1)
  ) {
    throw new Error("expectedDraftVersion must be a positive integer");
  }
  if (input.publish !== undefined && typeof input.publish !== "boolean") {
    throw new Error("publish must be a boolean");
  }
  if (input.dryRun !== undefined && typeof input.dryRun !== "boolean") {
    throw new Error("dryRun must be a boolean");
  }
  return input as FlowConfigEnvelope;
}

function resolveExisting(store: Store, envelope: FlowConfigEnvelope): ExistingFlow | undefined {
  const flow = envelope.flow as Record<string, unknown>;
  const slug = typeof flow.slug === "string" ? flow.slug : "";
  const summary = envelope.flowId
    ? store.listFlows().find((item) => item.id === envelope.flowId)
    : store.listFlows().find((item) => item.slug === slug);
  if (envelope.flowId && !summary) throw new Error("Flow not found");
  if (!summary) return undefined;
  const draft = store.getFlow(summary.id, "draft");
  if (!draft) throw new Error("Flow draft not found");
  return {
    id: summary.id,
    draftVersion: summary.draftVersion,
    activeVersion: summary.activeVersion,
    definition: draft.definition,
  };
}

function normalizeAssets(
  input: Record<string, unknown>,
  existing?: FlowDefinition["assets"],
): FlowDefinition["assets"] {
  const groups = ["afterGate1", "afterGate2", "deliveryBundle", "postReceipt"] as const;
  const normalized = {} as FlowDefinition["assets"];
  for (const group of groups) {
    const values = input[group];
    if (!Array.isArray(values)) throw new Error(`assets.${group} must be an array`);
    const previous = new Map((existing?.[group] ?? []).map((asset) => [asset.id, asset]));
    normalized[group] = values.map((value, index) => {
      if (!isRecord(value)) throw new Error(`assets.${group}[${index}] is invalid`);
      const id = requiredText(value.id, `assets.${group}[${index}].id`, 100);
      const kind = String(value.kind ?? "");
      if (!["audio", "image", "document"].includes(kind)) {
        throw new Error(`assets.${group}[${index}].kind is invalid`);
      }
      const prior = previous.get(id);
      const path = typeof value.path === "string" && value.path.trim()
        ? value.path.trim()
        : prior?.path ?? "";
      const filename = typeof value.filename === "string" && value.filename.trim()
        ? value.filename.trim().slice(0, 255)
        : prior?.filename;
      return {
        id,
        label: requiredText(value.label, `assets.${group}[${index}].label`, 160),
        kind: kind as FlowAsset["kind"],
        path,
        ...(filename ? { filename } : {}),
      };
    }) as FlowAsset[];
  }
  return normalized;
}

function validateRequiredAssets(assets: FlowDefinition["assets"]): void {
  if (
    assets.afterGate1.length !== 2 ||
    assets.afterGate2.length !== 2 ||
    assets.deliveryBundle.length !== 5
  ) {
    throw new Error("Flow must contain the 2 + 2 + 5 required assets");
  }
  const required = [
    [assets.afterGate1, "audio_1", "audio"],
    [assets.afterGate1, "mockup", "image"],
    [assets.afterGate2, "offer", "image"],
    [assets.afterGate2, "audio_2", "audio"],
    ...Array.from({ length: 5 }, (_, index) => [
      assets.deliveryBundle,
      `core_${index + 1}`,
      "document",
    ]),
  ] as Array<[FlowAsset[], string, FlowAsset["kind"]]>;
  if (required.some(([group, id, kind]) => !group.some((asset) => asset.id === id && asset.kind === kind))) {
    throw new Error("Flow asset identifiers or kinds are invalid");
  }
}

function requiredFlowAssets(flow: FlowDefinition): FlowAsset[] {
  const required = [
    flow.assets.afterGate1.find((asset) => asset.id === "audio_1"),
    flow.assets.afterGate1.find((asset) => asset.id === "mockup"),
    flow.assets.afterGate2.find((asset) => asset.id === "offer"),
    flow.assets.afterGate2.find((asset) => asset.id === "audio_2"),
    ...Array.from({ length: 5 }, (_, index) =>
      flow.assets.deliveryBundle.find((asset) => asset.id === `core_${index + 1}`),
    ),
  ];
  return required.filter((asset): asset is FlowAsset => Boolean(asset));
}

function isReadableAsset(path: string, assetRoot: string): boolean {
  const root = resolve(assetRoot);
  const target = resolve(path);
  if (!target.startsWith(`${root}${sep}`)) return false;
  try {
    accessSync(target, constants.R_OK);
    return statSync(target).isFile();
  } catch {
    return false;
  }
}

function allAssets(flow: FlowDefinition): FlowAsset[] {
  return allAssetsFromGroups(flow.assets);
}

function allAssetsFromGroups(assets: FlowDefinition["assets"]): FlowAsset[] {
  return [
    ...assets.afterGate1,
    ...assets.afterGate2,
    ...assets.deliveryBundle,
    ...assets.postReceipt,
  ];
}

function sameDefinition(left: FlowDefinition, right: FlowDefinition): boolean {
  return canonicalJson(left) === canonicalJson(right);
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(sortValue(value));
}

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortValue);
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, sortValue(value[key])]),
  );
}

function requiredText(value: unknown, field: string, max: number): string {
  if (typeof value !== "string" || !value.trim() || value.length > max) {
    throw new Error(`${field} must be a non-empty string of at most ${max} characters`);
  }
  if (/\u0000/.test(value)) throw new Error(`${field} contains an invalid control character`);
  return value.trim();
}

function finiteNumber(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`${field} must be a finite number`);
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, any> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
