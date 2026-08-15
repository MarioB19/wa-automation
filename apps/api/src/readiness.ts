import { accessSync, constants, statSync } from "node:fs";
import type { Store } from "./store.js";
import type {
  AiRuntimeStatus,
  DeploymentReadiness,
  DeploymentReadinessCheck,
  FlowDefinition,
} from "./types.js";
import type { SessionSnapshot } from "../../worker/src/session-manager.js";
import {
  isCompletePaymentProfile,
  paymentTemplateValidationErrors,
  paymentValidationErrors,
} from "./payment-profile.js";

export function buildDeploymentReadiness(input: {
  store: Store;
  ai: AiRuntimeStatus;
  session: SessionSnapshot;
}): DeploymentReadiness {
  const { store, ai, session } = input;
  const settings = store.getSettings();
  const activeFlows = store
    .listFlows()
    .map((item) => store.getFlow(item.id, "active")?.definition)
    .filter((flow): flow is FlowDefinition => flow?.enabled === true);
  const flow = activeFlows.find((item) => item.isDefault) ?? activeFlows[0] ?? null;
  const requiredAssets = flow ? requiredFlowAssets(flow) : [];
  const missingAssets = requiredAssets.filter(
    ({ asset, kind }) => !asset || asset.kind !== kind || !isReadableFile(asset.path),
  ).length;
  const flowsWithTemplateIssues = activeFlows.filter(
    (item) => paymentTemplateValidationErrors(item.copy.paymentInstructions, true).length > 0,
  );
  const flowsWithPaymentIssues = activeFlows.filter(
    (item) =>
      !isCompletePaymentProfile(item.payment) ||
      paymentValidationErrors(item.payment).length > 0,
  );
  const flowsWithDestinationIssues = activeFlows.filter(
    (item) =>
      item.payment.clabe.length !== 18 ||
      item.payment.destinationLast4 !== item.payment.clabe.slice(-4),
  );

  const checks: DeploymentReadinessCheck[] = [
    check("database", "Base de datos", "server", true, "SQLite abrió y respondió correctamente."),
    check(
      "active_flow",
      "Flujo publicado",
      "server",
      Boolean(flow),
      flow ? `${flow.name} está activo.` : "No existe un flujo activo y publicado.",
    ),
    check(
      "activation_rules",
      "Palabras de activación",
      "server",
      Boolean(flow?.activationRules.some((rule) => rule.enabled && rule.value.trim())),
      flow?.activationRules.some((rule) => rule.enabled && rule.value.trim())
        ? "Hay al menos un activador habilitado."
        : "Configura y publica al menos un activador.",
    ),
    check(
      "flow_assets",
      "Archivos del flujo",
      "server",
      Boolean(flow) && requiredAssets.length === 9 && missingAssets === 0,
      flow
        ? missingAssets === 0 && requiredAssets.length === 9
          ? "Los 9 archivos requeridos están configurados y son legibles."
          : `Faltan o no son utilizables ${missingAssets} de 9 archivos requeridos.`
        : "No se pueden validar archivos sin un flujo activo.",
    ),
    check(
      "payment_template",
      "Mensaje bancario",
      "server",
      activeFlows.length > 0 && flowsWithTemplateIssues.length === 0,
      activeFlows.length > 0 && flowsWithTemplateIssues.length === 0
        ? "Cada flujo activo inserta banco, titular y CLABE desde su versión publicada."
        : flowIssueDetail(flowsWithTemplateIssues, "Corrige los placeholders del mensaje bancario"),
    ),
    check(
      "payment_secrets",
      "Datos bancarios por flujo",
      "server",
      activeFlows.length > 0 && flowsWithPaymentIssues.length === 0,
      activeFlows.length > 0 && flowsWithPaymentIssues.length === 0
        ? "Banco, titular y CLABE están completos en cada flujo activo."
        : flowIssueDetail(flowsWithPaymentIssues, "Completa Flujos → Cobro"),
    ),
    check(
      "payment_destination",
      "Destino del comprobante",
      "server",
      activeFlows.length > 0 && flowsWithDestinationIssues.length === 0,
      activeFlows.length > 0 && flowsWithDestinationIssues.length === 0
        ? "La terminación esperada se deriva de la CLABE de cada flujo."
        : flowIssueDetail(flowsWithDestinationIssues, "Reemplaza la CLABE para recalcular la terminación"),
    ),
    check(
      "openai",
      "OpenAI",
      "server",
      ai.configured,
      ai.configured
        ? `${ai.sellerModel} y ${ai.receiptModel} están configurados.`
        : "Falta una OPENAI_API_KEY completa con formato utilizable.",
    ),
    check(
      "timing",
      "Tiempos del flujo",
      "server",
      Boolean(
        flow &&
          flow.timing.paymentDelayMinutes >= 0 &&
          flow.timing.remarketing1Hours > 0 &&
          flow.timing.remarketing2Hours > flow.timing.remarketing1Hours,
      ),
      flow
        ? `Cobro +${flow.timing.paymentDelayMinutes} min · RM1 +${flow.timing.remarketing1Hours} h · RM2 +${flow.timing.remarketing2Hours} h.`
        : "No se pudieron validar los tiempos.",
    ),
    check(
      "whatsapp_session",
      "Sesión de WhatsApp",
      "phone",
      session.provider === "openwa" && session.status === "ready",
      session.provider === "openwa" && session.status === "ready"
        ? `La sesión ${session.sessionId} está conectada.`
        : "Escanea el QR con el número Business dedicado y espera estado Listo.",
    ),
    check(
      "safe_controls",
      "Guardas de validación",
      "phone",
      settings.globalKillSwitch && settings.outboxMode === "preview",
      settings.globalKillSwitch && settings.outboxMode === "preview"
        ? "Kill switch encendido y cada salida requiere aprobación."
        : "Para iniciar el E2E usa kill switch encendido y salida Preview.",
    ),
  ];

  const serverReady = checks
    .filter((item) => item.phase === "server")
    .every((item) => item.status === "pass");
  const phoneReady = serverReady && checks
    .filter((item) => item.phase === "phone")
    .every((item) => item.status === "pass");

  return { serverReady, phoneReady, generatedAt: Date.now(), checks };
}

function check(
  id: string,
  label: string,
  phase: DeploymentReadinessCheck["phase"],
  passed: boolean,
  detail: string,
): DeploymentReadinessCheck {
  return { id, label, phase, status: passed ? "pass" : "pending", detail };
}

function requiredFlowAssets(flow: FlowDefinition) {
  return [
    { asset: flow.assets.afterGate1.find((asset) => asset.id === "audio_1"), kind: "audio" },
    { asset: flow.assets.afterGate1.find((asset) => asset.id === "mockup"), kind: "image" },
    { asset: flow.assets.afterGate2.find((asset) => asset.id === "offer"), kind: "image" },
    { asset: flow.assets.afterGate2.find((asset) => asset.id === "audio_2"), kind: "audio" },
    ...Array.from({ length: 5 }, (_, index) => ({
      asset: flow.assets.deliveryBundle.find((asset) => asset.id === `core_${index + 1}`),
      kind: "document",
    })),
  ];
}

function flowIssueDetail(flows: FlowDefinition[], instruction: string): string {
  if (flows.length === 0) return `${instruction}; no existe un flujo activo para validar.`;
  const names = flows.slice(0, 3).map((flow) => flow.name).join(", ");
  const remainder = flows.length > 3 ? ` y ${flows.length - 3} más` : "";
  return `${instruction}: ${names}${remainder}.`;
}

function isReadableFile(path: string | undefined): boolean {
  if (!path) return false;
  try {
    accessSync(path, constants.R_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}
