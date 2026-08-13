export interface SendTextInput {
  conversationId: string;
  body: string;
  dedupeKey: string;
}

export interface SendMediaInput {
  conversationId: string;
  assetId: string;
  dedupeKey: string;
}

export interface ProviderMessage {
  id: string;
  acceptedAt: number;
}

export interface ProviderHealth {
  status: "ready" | "paused" | "disconnected";
  detail?: string;
}

export interface MessagingProvider {
  start(): Promise<void>;
  sendText(input: SendTextInput): Promise<ProviderMessage>;
  sendMedia(input: SendMediaInput): Promise<ProviderMessage>;
  markRead(messageId: string): Promise<void>;
  getHealth(): Promise<ProviderHealth>;
  stop(): Promise<void>;
}

export interface PaymentInstructions {
  profileId: string;
  displayText: string;
}

export interface PaymentInstructionsProvider {
  getInstructions(profileId: string): Promise<PaymentInstructions>;
}
