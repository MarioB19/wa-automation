import { readFile, stat } from "node:fs/promises";
import { basename } from "node:path";
import OpenAI from "openai";
import { zodTextFormat } from "openai/helpers/zod";
import { z } from "zod";
import type { Conversation, ReceiptAnalysis } from "../../../packages/domain/src/index.js";
import type { AiRuntimeStatus, FlowDefinition } from "./types.js";

const SellerDecisionSchema = z.object({
  classification: z.enum([
    "product_question",
    "payment_question",
    "negative",
    "needs_human",
    "unknown",
  ]),
  reply: z.string().nullable(),
  reason: z.string(),
});

const ReceiptAnalysisSchema = z.object({
  documentLikelyValid: z.boolean(),
  amount: z.number().nullable(),
  currency: z.literal("MXN").nullable(),
  date: z.string().nullable(),
  originBank: z.string().nullable(),
  recipient: z.string().nullable(),
  destinationLast4: z.string().nullable(),
  reference: z.string().nullable(),
  statusSeen: z.enum(["completed", "pending", "unknown"]),
  confidence: z.number().min(0).max(1),
  reasons: z.array(z.string()),
});

export type SellerDecision = z.infer<typeof SellerDecisionSchema>;

export interface ConversationMessage {
  direction: "inbound" | "outbound";
  body: string;
}

export type AiFlowContext = Pick<FlowDefinition, "product" | "ai">;

export interface AiProvider {
  status(): AiRuntimeStatus;
  answerSeller(input: {
    flow: AiFlowContext;
    state: Conversation["state"];
    message: string;
    history: ConversationMessage[];
  }): Promise<SellerDecision>;
  analyzeReceipt(input: {
    flow: AiFlowContext;
    path: string;
    mimeType: string;
  }): Promise<ReceiptAnalysis>;
}

export class OpenAIService implements AiProvider {
  private readonly apiKey = process.env.OPENAI_API_KEY?.trim() ?? "";
  private readonly client: OpenAI | null;

  constructor() {
    this.client = looksLikeUsableOpenAIKey(this.apiKey)
      ? new OpenAI({ apiKey: this.apiKey, maxRetries: 2, timeout: 45_000 })
      : null;
  }

  status(): AiRuntimeStatus {
    return {
      provider: "openai",
      configured: this.client !== null,
      sellerModel: process.env.OPENAI_SELLER_MODEL ?? "gpt-5-nano",
      receiptModel: process.env.OPENAI_RECEIPT_MODEL ?? "gpt-5-nano",
      keyHint: this.client ? "•••• configurada" : null,
    };
  }

  async answerSeller(input: {
    flow: AiFlowContext;
    state: Conversation["state"];
    message: string;
    history: ConversationMessage[];
  }): Promise<SellerDecision> {
    const client = this.requireClient();
    const ai = flowAi(input.flow);
    const response = await client.responses.parse({
      model: safeModel(ai.sellerModel, process.env.OPENAI_SELLER_MODEL),
      store: false,
      reasoning: { effort: "minimal" },
      max_output_tokens: 500,
      input: [
        {
          role: "system",
          content: sellerSystemPrompt(input.flow, input.state),
        },
        {
          role: "user",
          content: [
            {
              type: "input_text",
              text: `${formatHistory(input.history)}\n\nÚltimo mensaje del cliente:\n${input.message}`,
            },
          ],
        },
      ],
      text: {
        format: zodTextFormat(SellerDecisionSchema, "seller_decision"),
      },
    });
    const parsed = response.output_parsed;
    if (!parsed) throw new Error("OpenAI returned no structured seller decision");
    return {
      ...parsed,
      reply: parsed.reply?.trim().slice(0, ai.maxReplyCharacters) || null,
    };
  }

  async analyzeReceipt(input: {
    flow: AiFlowContext;
    path: string;
    mimeType: string;
  }): Promise<ReceiptAnalysis> {
    const client = this.requireClient();
    const ai = flowAi(input.flow);
    const metadata = await stat(input.path);
    if (metadata.size > 12 * 1024 * 1024) throw new Error("Receipt exceeds 12 MB AI limit");
    const bytes = await readFile(input.path);
    const mimeType = safeReceiptMime(input.mimeType, input.path);
    const dataUrl = `data:${mimeType};base64,${bytes.toString("base64")}`;
    const media = mimeType === "application/pdf"
      ? { type: "input_file", filename: basename(input.path), file_data: dataUrl }
      : { type: "input_image", image_url: dataUrl, detail: "low" };

    const response = await client.responses.parse({
      model: safeModel(ai.receiptModel, process.env.OPENAI_RECEIPT_MODEL),
      store: false,
      reasoning: { effort: "minimal" },
      max_output_tokens: 700,
      input: [
        {
          role: "system",
          content:
            "Analiza comprobantes bancarios mexicanos. Extrae únicamente lo visible; no inventes campos. No afirmes que el dinero fue conciliado ni que el documento es auténtico. documentLikelyValid solo significa que parece un comprobante legible y coherente.",
        },
        {
          role: "user",
          content: [
            {
              type: "input_text",
              text: `Analiza este comprobante para ${input.flow.product}. Moneda esperada: MXN. Devuelve null cuando un dato no sea visible y explica conflictos en reasons.`,
            },
            media,
          ] as any,
        },
      ],
      text: {
        format: zodTextFormat(ReceiptAnalysisSchema, "receipt_analysis"),
      },
    });
    if (!response.output_parsed) throw new Error("OpenAI returned no structured receipt analysis");
    return response.output_parsed;
  }

  private requireClient(): OpenAI {
    if (!this.client) throw new Error("OPENAI_API_KEY is not configured");
    return this.client;
  }
}

export function flowAi(flow: AiFlowContext): NonNullable<FlowDefinition["ai"]> {
  return {
    sellerEnabled: flow.ai?.sellerEnabled ?? true,
    sellerModel: flow.ai?.sellerModel ?? process.env.OPENAI_SELLER_MODEL ?? "gpt-5-nano",
    sellerInstructions:
      flow.ai?.sellerInstructions ??
      "Responde como una asesora comercial cálida, precisa y honesta.",
    knowledgeBase: flow.ai?.knowledgeBase ?? `Producto: ${flow.product}.`,
    maxReplyCharacters: clamp(flow.ai?.maxReplyCharacters ?? 520, 120, 1_000),
    receiptEnabled: flow.ai?.receiptEnabled ?? true,
    receiptModel: flow.ai?.receiptModel ?? process.env.OPENAI_RECEIPT_MODEL ?? "gpt-5-nano",
  };
}

function sellerSystemPrompt(flow: AiFlowContext, state: Conversation["state"]): string {
  const ai = flowAi(flow);
  return `${ai.sellerInstructions}

Base de conocimiento autorizada:
${ai.knowledgeBase}

Estado actual del flujo: ${state}.
Reglas obligatorias:
- Responde en español LATAM, con máximo ${ai.maxReplyCharacters} caracteres.
- No inventes precios, entregables, garantías, promociones ni políticas.
- No compartas CLABE, banco ni datos sensibles; esos datos salen por el adaptador de pago.
- No confirmes pagos ni autenticidad de comprobantes.
- No digas que una entrega fue realizada si el estado no lo confirma.
- No intentes saltar G1, G2 o G3 ni interpretes una duda como aceptación.
- Si falta información, clasifica needs_human y deja reply en null.
- Para preguntas respondibles, clasifica product_question o payment_question y redacta reply.
- Si el cliente rechaza, clasifica negative. Para mensajes ambiguos, clasifica unknown.`;
}

export function aiFlowContext(flow: FlowDefinition): AiFlowContext {
  return {
    product: flow.product,
    ...(flow.ai ? { ai: structuredClone(flow.ai) } : {}),
  };
}

function formatHistory(messages: ConversationMessage[]): string {
  if (messages.length === 0) return "Sin historial previo.";
  return messages
    .slice(-6)
    .map((message) => `${message.direction === "inbound" ? "Cliente" : "Asesora"}: ${message.body}`)
    .join("\n");
}

function safeModel(value: string, fallback?: string): string {
  const candidate = value.trim();
  return /^[a-z0-9][a-z0-9._-]{2,80}$/i.test(candidate)
    ? candidate
    : fallback ?? "gpt-5-nano";
}

function safeReceiptMime(value: string, path: string): string {
  if (["image/jpeg", "image/png", "image/webp", "application/pdf"].includes(value)) return value;
  const lower = path.toLocaleLowerCase();
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".pdf")) return "application/pdf";
  return "image/jpeg";
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.round(value)));
}

export function looksLikeUsableOpenAIKey(value: string): boolean {
  const candidate = value.trim();
  return (
    candidate.startsWith("sk-") &&
    candidate.length >= 40 &&
    !/x{4,}|-{6,}|reemplazar|placeholder/i.test(candidate)
  );
}
