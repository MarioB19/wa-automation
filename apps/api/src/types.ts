import type { Conversation } from "../../../packages/domain/src/index.js";

export type OperatingMode = "shadow" | "closed_loop";
export type OutboxMode = "preview" | "automatic";
export type ContactPolicy = "allowlist" | "all_inbound";
export type SessionStatus =
  | "disabled"
  | "idle"
  | "starting"
  | "qr"
  | "ready"
  | "disconnected"
  | "error";

export interface ActivationRule {
  id: string;
  mode: "contains" | "exact" | "starts_with" | "regex";
  value: string;
  enabled: boolean;
}

export interface FlowAsset {
  id: string;
  label: string;
  kind: "audio" | "image" | "document";
  path: string;
  filename?: string;
}

export interface FlowPaymentProfile {
  bank: string;
  holder: string;
  clabe: string;
  destinationLast4: string;
}

export interface FlowDefinition {
  schemaVersion: 1;
  name: string;
  slug: string;
  product: string;
  enabled: boolean;
  isDefault: boolean;
  activationRules: ActivationRule[];
  copy: {
    gate1: string;
    gate2: string;
    gate3: string;
    remarketing1: string;
    remarketing2: string;
    receiptRetry: string;
    receiptConflict: string;
    postReceiptSuccess: string;
    paymentInstructions: string;
  };
  assets: {
    afterGate1: FlowAsset[];
    afterGate2: FlowAsset[];
    deliveryBundle: FlowAsset[];
    postReceipt: FlowAsset[];
  };
  timing: {
    paymentDelayMinutes: number;
    remarketing1Hours: number;
    remarketing2Hours: number;
  };
  payment: FlowPaymentProfile;
  receipt: {
    approvalConfidence: number;
  };
  ai?: {
    sellerEnabled: boolean;
    sellerModel: string;
    sellerInstructions: string;
    knowledgeBase: string;
    maxReplyCharacters: number;
    receiptEnabled: boolean;
    receiptModel: string;
  };
}

export interface AppSettings {
  operatingMode: OperatingMode;
  outboxMode: OutboxMode;
  contactPolicy: ContactPolicy;
  globalKillSwitch: boolean;
  sessionId: string;
}

export interface InboundEnvelope {
  providerMessageId: string;
  contactRef: string;
  displayName?: string;
  body: string;
  type: "text" | "audio" | "image" | "document" | "unknown";
  mediaSha256?: string;
  mediaPath?: string;
  mimeType?: string;
  at: number;
}

export interface AiRuntimeStatus {
  provider: "openai";
  configured: boolean;
  sellerModel: string;
  receiptModel: string;
  keyHint: string | null;
}

export interface DeploymentReadinessCheck {
  id: string;
  label: string;
  phase: "server" | "phone";
  status: "pass" | "pending" | "fail";
  detail: string;
}

export interface DeploymentReadiness {
  serverReady: boolean;
  phoneReady: boolean;
  generatedAt: number;
  checks: DeploymentReadinessCheck[];
}

export interface ConversationRecord {
  id: string;
  contactRef: string;
  contactMasked: string;
  displayName: string | null;
  flowId: string | null;
  flowVersion: number | null;
  state: Conversation["state"];
  domain: Conversation;
  humanControl: boolean;
  lastMessageAt: number;
  createdAt: number;
  updatedAt: number;
}

export interface ApiEvent {
  id: string;
  type: string;
  payload: unknown;
  at: number;
}
