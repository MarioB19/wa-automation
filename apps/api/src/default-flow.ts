import type { FlowDefinition } from "./types.js";
import { normalizeFlowPayment } from "./payment-profile.js";

export const DEFAULT_COSTURA_FLOW: FlowDefinition = {
  schemaVersion: 1,
  name: "Costura que Vende · Acuerdo v2",
  slug: "costura-acuerdo-v2",
  product: "Costura que Vende",
  enabled: true,
  isDefault: true,
  activationRules: [
    { id: "costura", mode: "contains", value: "costura", enabled: true },
    { id: "moldes", mode: "contains", value: "quiero los moldes", enabled: true },
    { id: "info", mode: "exact", value: "Quiero más información", enabled: true },
  ],
  copy: {
    gate1:
      "¡Hola! Soy el asistente de El Taller de Lupita 🧵\nPara orientarte bien: ¿ya coses o apenas estás aprendiendo?",
    gate2:
      "Estos moldes están organizados para que puedas empezar desde tu nivel.\n¿Quieres que te explique cómo funciona recibir todo primero y pagar después?",
    gate3:
      "Entonces quedamos así: te envío ahora los 100 moldes y los 4 bonos. Tú los revisas con calma y después pagas los 97 pesos.\n¿Aceptas este acuerdo?",
    remarketing1:
      "Solo paso a recordarte el acuerdo que hicimos. Cuando hagas la transferencia, mándame tu comprobante por aquí 💛",
    remarketing2:
      "Cuando te envié todo sin conocerte, hice un acto de confianza en ti. Este es mi último recordatorio del acuerdo. Si ya transferiste, envíame tu comprobante; si no deseas continuar, no volveré a escribirte.",
    receiptRetry:
      "No pude leer bien el monto del comprobante. ¿Me mandas otra imagen más clara, por favor?",
    receiptConflict:
      "Voy a revisar este comprobante personalmente para darte una respuesta correcta.",
    postReceiptSuccess:
      "✅ Recibí y aprobé tu comprobante. Gracias por cumplir tu palabra 💛",
    paymentInstructions:
      "Tal como acordamos, puedes hacer la transferencia por 97 MXN:\n\nBanco: {{BANK}}\nTitular: {{HOLDER}}\nCLABE: {{CLABE}}\n\nDespués mándame el comprobante por aquí.",
  },
  assets: {
    afterGate1: [
      {
        id: "audio_1",
        label: "Audio 1",
        kind: "audio",
        path: "",
      },
      {
        id: "mockup",
        label: "Mockup",
        kind: "image",
        path: "",
      },
    ],
    afterGate2: [
      {
        id: "offer",
        label: "Oferta",
        kind: "image",
        path: "",
      },
      {
        id: "audio_2",
        label: "Audio 2",
        kind: "audio",
        path: "",
      },
    ],
    deliveryBundle: Array.from({ length: 5 }, (_, index) => ({
      id: `core_${index + 1}`,
      label: `Entrega ${index + 1}`,
      kind: "document" as const,
      path: "",
    })),
    postReceipt: [],
  },
  timing: {
    paymentDelayMinutes: 30,
    remarketing1Hours: 2,
    remarketing2Hours: 23,
  },
  payment: {
    bank: "",
    holder: "",
    clabe: "",
    destinationLast4: "",
  },
  receipt: {
    approvalConfidence: 0.8,
  },
  ai: {
    sellerEnabled: true,
    sellerModel: "gpt-5-nano",
    sellerInstructions:
      "Responde como una asesora cálida, clara y honesta de El Taller de Lupita. Ayuda a resolver dudas sin presionar ni inventar beneficios.",
    knowledgeBase:
      "Producto: Costura que Vende. Incluye 100 moldes y 4 bonos. Precio acordado: 97 MXN después de recibir el material. La entrega ocurre únicamente tras aceptar expresamente el acuerdo.",
    maxReplyCharacters: 520,
    receiptEnabled: true,
    receiptModel: "gpt-5-nano",
  },
};

export function withFlowDefaults(definition: FlowDefinition): FlowDefinition {
  const sellerModel = definition.ai?.sellerModel === "gpt-5.6-terra"
    ? process.env.OPENAI_SELLER_MODEL ?? "gpt-5-nano"
    : definition.ai?.sellerModel;
  const receiptModel = definition.ai?.receiptModel === "gpt-5.6-terra"
    ? process.env.OPENAI_RECEIPT_MODEL ?? "gpt-5-nano"
    : definition.ai?.receiptModel;
  return {
    ...definition,
    payment: normalizeFlowPayment(definition.payment),
    receipt: {
      ...DEFAULT_COSTURA_FLOW.receipt,
      ...definition.receipt,
    },
    ai: {
      ...DEFAULT_COSTURA_FLOW.ai!,
      ...definition.ai,
      ...(sellerModel ? { sellerModel } : {}),
      ...(receiptModel ? { receiptModel } : {}),
    },
  };
}
