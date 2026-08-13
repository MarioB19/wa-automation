import type {
  MessagingProvider,
  PaymentInstructions,
  PaymentInstructionsProvider,
  ProviderHealth,
  ProviderMessage,
  SendMediaInput,
  SendTextInput,
} from "./types.js";

export interface SimulatedOutbound {
  id: string;
  kind: "text" | "media";
  conversationId: string;
  content: string;
  dedupeKey: string;
}

export class SimulatorProvider implements MessagingProvider {
  readonly outbound: SimulatedOutbound[] = [];
  readonly markedRead: string[] = [];
  private readonly sentDedupeKeys = new Set<string>();
  private status: ProviderHealth["status"] = "paused";
  private sequence = 0;

  async start(): Promise<void> {
    this.status = "ready";
  }

  async sendText(input: SendTextInput): Promise<ProviderMessage> {
    this.assertReady();
    return this.record("text", input.conversationId, input.body, input.dedupeKey);
  }

  async sendMedia(input: SendMediaInput): Promise<ProviderMessage> {
    this.assertReady();
    return this.record("media", input.conversationId, input.assetId, input.dedupeKey);
  }

  async markRead(messageId: string): Promise<void> {
    this.markedRead.push(messageId);
  }

  async getHealth(): Promise<ProviderHealth> {
    return { status: this.status };
  }

  async stop(): Promise<void> {
    this.status = "paused";
  }

  disconnect(): void {
    this.status = "disconnected";
  }

  private record(
    kind: SimulatedOutbound["kind"],
    conversationId: string,
    content: string,
    dedupeKey: string,
  ): ProviderMessage {
    const existing = this.outbound.find((message) => message.dedupeKey === dedupeKey);
    if (existing !== undefined) {
      return { id: existing.id, acceptedAt: 0 };
    }

    this.sentDedupeKeys.add(dedupeKey);
    const id = `sim-${++this.sequence}`;
    this.outbound.push({ id, kind, conversationId, content, dedupeKey });
    return { id, acceptedAt: 0 };
  }

  private assertReady(): void {
    if (this.status !== "ready") {
      throw new Error(`Simulator provider is ${this.status}`);
    }
  }
}

export class FakePaymentInstructionsProvider implements PaymentInstructionsProvider {
  async getInstructions(profileId: string): Promise<PaymentInstructions> {
    return {
      profileId,
      displayText: `[SIMULATION:${profileId}] Datos bancarios ficticios`,
    };
  }
}
