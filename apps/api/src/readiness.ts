import { accessSync, constants, statSync } from "node:fs";
import type { Store } from "./store.js";
import type {
  AiRuntimeStatus,
  DeploymentReadiness,
  DeploymentReadinessCheck,
  FlowDefinition,
} from "./types.js";
import type { SessionSnapshot } from "../../worker/src/session-manager.js";

const REQUIRED_PAYMENT_PLACEHOLDERS = ["BANK", "HOLDER", "CLABE"] as const;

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
  const paymentTemplate = flow?.copy.paymentInstructions ?? "";
  const missingPlaceholders = REQUIRED_PAYMENT_PLACEHOLDERS.filter(
    (name) => !paymentTemplate.includes(`{{${name}}}`),
  );
  const bank = process.env.PAYMENT_BANK?.trim() ?? "";
  const holder = process.env.PAYMENT_HOLDER?.trim() ?? "";
  const clabe = (process.env.PAYMENT_CLABE ?? "").replace(/\D/g, "");
  const destinations = (process.env.PAYMENT_DESTINATION_LAST4 ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);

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
      Boolean(flow) && missingPlaceholders.length === 0,
      missingPlaceholders.length === 0
        ? "El mensaje inserta banco, titular y CLABE desde secretos."
        : `Faltan placeholders: ${missingPlaceholders.map((name) => `{{${name}}}`).join(", ")}.`,
    ),
    check(
      "payment_secrets",
      "Datos bancarios",
      "server",
      bank.length >= 2 && holder.length >= 3 && clabe.length === 18,
      bank.length >= 2 && holder.length >= 3 && clabe.length === 18
        ? "Banco, titular y CLABE tienen formato utilizable."
        : "Configura PAYMENT_BANK, PAYMENT_HOLDER y una CLABE de 18 dígitos.",
    ),
    check(
      "payment_destination",
      "Destino del comprobante",
      "server",
      clabe.length === 18 && destinations.includes(clabe.slice(-4)),
      clabe.length === 18 && destinations.includes(clabe.slice(-4))
        ? "La terminación esperada coincide con la CLABE configurada."
        : "PAYMENT_DESTINATION_LAST4 debe incluir los últimos 4 dígitos de la CLABE.",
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

function isReadableFile(path: string | undefined): boolean {
  if (!path) return false;
  try {
    accessSync(path, constants.R_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}
