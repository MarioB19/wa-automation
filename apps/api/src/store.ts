import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import Database from "better-sqlite3";
import { newConversation, type Conversation } from "../../../packages/domain/src/index.js";
import { DEFAULT_COSTURA_FLOW, withFlowDefaults } from "./default-flow.js";
import {
  legacyPaymentFromEnvironment,
  normalizeFlowPayment,
} from "./payment-profile.js";
import { LocalPrivacy } from "./privacy.js";
import type {
  AppSettings,
  ConversationRecord,
  FlowDefinition,
  FlowPaymentProfile,
  InboundEnvelope,
} from "./types.js";

type SqlValue = string | number | bigint | null;

const PAYMENT_STORAGE_NAMESPACE = "vibe-flow-payment:";
const PAYMENT_STORAGE_PREFIX = `${PAYMENT_STORAGE_NAMESPACE}v1:`;
const PAYMENT_FIELDS = ["bank", "holder", "clabe", "destinationLast4"] as const;

type PaymentField = (typeof PAYMENT_FIELDS)[number];
type StoredPaymentProfile = Partial<Record<PaymentField, unknown>>;
type StoredFlowDefinition = Omit<FlowDefinition, "payment"> & {
  payment?: StoredPaymentProfile;
};

export class Store {
  private readonly db: Database.Database;
  readonly privacy: LocalPrivacy;

  constructor(
    path = process.env.DATABASE_PATH ?? "./data/vibe-wa.sqlite",
    keyPath = process.env.LOCAL_ENCRYPTION_KEY_PATH ?? "./data/app.key",
  ) {
    const absolute = resolve(path);
    mkdirSync(dirname(absolute), { recursive: true });
    this.privacy = new LocalPrivacy(keyPath);
    this.db = new Database(absolute);
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec("PRAGMA foreign_keys = ON");
    this.db.exec("PRAGMA secure_delete = ON");
    this.migrate();
    this.seed();
  }

  getSettings(): AppSettings {
    const values = Object.fromEntries(
      this.all<{ key: string; value: string }>("SELECT key, value FROM settings").map(
        (row) => [row.key, row.value],
      ),
    );
    return {
      operatingMode: values.operatingMode === "closed_loop" ? "closed_loop" : "shadow",
      outboxMode: values.outboxMode === "automatic" ? "automatic" : "preview",
      contactPolicy: values.contactPolicy === "all_inbound" ? "all_inbound" : "allowlist",
      globalKillSwitch: values.globalKillSwitch !== "false",
      sessionId: values.sessionId ?? "vibe-wa-qa",
    };
  }

  updateSettings(patch: Partial<AppSettings>): AppSettings {
    const allowed = [
      "operatingMode",
      "outboxMode",
      "contactPolicy",
      "globalKillSwitch",
      "sessionId",
    ] as const;
    const statement = this.db.prepare(
      "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    );
    for (const key of allowed) {
      const value = patch[key];
      if (value !== undefined) statement.run(key, String(value));
    }
    this.event("settings.updated", patch);
    return this.getSettings();
  }

  listAllowlist(): Array<{
    id: string;
    label: string;
    contactMasked: string;
    enabled: boolean;
    createdAt: number;
  }> {
    return this.all<{
      id: string;
      label: string;
      contact_masked: string;
      enabled: number;
      created_at: number;
    }>("SELECT id, label, contact_masked, enabled, created_at FROM allowlist ORDER BY created_at DESC").map(
      (row) => ({
        id: row.id,
        label: row.label,
        contactMasked: row.contact_masked,
        enabled: row.enabled === 1,
        createdAt: row.created_at,
      }),
    );
  }

  addAllowlist(contactRef: string, label: string): string {
    const normalized = normalizeContact(contactRef);
    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO allowlist
          (id, label, contact_hash, contact_cipher, contact_masked, enabled, created_at)
         VALUES (?, ?, ?, ?, ?, 1, ?)`,
      )
      .run(
        id,
        label.trim() || "QA",
        this.privacy.hash(normalized),
        this.privacy.encrypt(normalized),
        this.privacy.mask(normalized),
        Date.now(),
      );
    this.event("allowlist.added", { id, label, contactMasked: this.privacy.mask(normalized) });
    return id;
  }

  setAllowlistEnabled(id: string, enabled: boolean): void {
    this.db.prepare("UPDATE allowlist SET enabled = ? WHERE id = ?").run(enabled ? 1 : 0, id);
    this.event("allowlist.updated", { id, enabled });
  }

  removeAllowlist(id: string): void {
    this.db.prepare("DELETE FROM allowlist WHERE id = ?").run(id);
    this.event("allowlist.removed", { id });
  }

  isAllowlisted(contactRef: string): boolean {
    const row = this.one<{ count: number }>(
      "SELECT COUNT(*) AS count FROM allowlist WHERE contact_hash = ? AND enabled = 1",
      this.privacy.hash(normalizeContact(contactRef)),
    );
    return (row?.count ?? 0) > 0;
  }

  isContactAllowed(contactRef: string): boolean {
    return this.getSettings().contactPolicy === "all_inbound" || this.isAllowlisted(contactRef);
  }

  reserveReceiptMediaAttempt(contactRef: string, maxPerHour = 4): boolean {
    const conversation = this.one<{ id: string; state: string }>(
      `SELECT id, state FROM conversations
       WHERE contact_hash = ?
       ORDER BY updated_at DESC
       LIMIT 1`,
      this.privacy.hash(normalizeContact(contactRef)),
    );
    if (
      !conversation ||
      ![
        "PAYMENT_INSTRUCTIONS_SENT",
        "REMARKETING_1_SENT",
        "CLOSED_UNPAID",
        "AWAITING_RECEIPT_RETRY",
      ].includes(conversation.state)
    ) {
      return false;
    }
    const limit = Math.max(1, Math.min(20, maxPerHour));
    const since = Date.now() - 60 * 60 * 1_000;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const recent = this.one<{ count: number }>(
        `SELECT COUNT(*) AS count FROM events
         WHERE conversation_id = ? AND type = 'receipt.media_download_attempted'
           AND created_at >= ?`,
        conversation.id,
        since,
      )?.count ?? 0;
      if (recent >= limit) {
        this.db.exec("ROLLBACK");
        return false;
      }
      this.event(
        "receipt.media_download_attempted",
        { limit, attempt: recent + 1 },
        conversation.id,
      );
      this.db.exec("COMMIT");
      return true;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  countRecentEvents(conversationId: string, type: string, since: number): number {
    return this.one<{ count: number }>(
      "SELECT COUNT(*) AS count FROM events WHERE conversation_id = ? AND type = ? AND created_at >= ?",
      conversationId,
      type,
      since,
    )?.count ?? 0;
  }

  getContactRefFromConversation(id: string): string | null {
    const row = this.one<{ contact_cipher: string }>(
      "SELECT contact_cipher FROM conversations WHERE id = ?",
      id,
    );
    return row ? this.privacy.decrypt(row.contact_cipher) : null;
  }

  listFlows(): Array<{
    id: string;
    name: string;
    slug: string;
    enabled: boolean;
    isDefault: boolean;
    activeVersion: number;
    draftVersion: number;
    updatedAt: number;
  }> {
    return this.all<{
      id: string;
      name: string;
      slug: string;
      enabled: number;
      is_default: number;
      active_version: number;
      draft_version: number;
      updated_at: number;
    }>(
      `SELECT id, name, slug, enabled, is_default, active_version, draft_version, updated_at
       FROM flows ORDER BY is_default DESC, updated_at DESC`,
    ).map((row) => ({
      id: row.id,
      name: row.name,
      slug: row.slug,
      enabled: row.enabled === 1,
      isDefault: row.is_default === 1,
      activeVersion: row.active_version,
      draftVersion: row.draft_version,
      updatedAt: row.updated_at,
    }));
  }

  getFlow(id: string, version: "active" | "draft" = "draft"): {
    id: string;
    version: number;
    definition: FlowDefinition;
    publishedAt: number | null;
  } | null {
    const flow = this.one<{
      active_version: number;
      draft_version: number;
    }>("SELECT active_version, draft_version FROM flows WHERE id = ?", id);
    if (!flow) return null;
    const number = version === "active" ? flow.active_version : flow.draft_version;
    const row = this.one<{ definition_json: string; published_at: number | null }>(
      "SELECT definition_json, published_at FROM flow_versions WHERE flow_id = ? AND version = ?",
      id,
      number,
    );
    return row
      ? {
          id,
          version: number,
          definition: this.deserializeFlowDefinition(row.definition_json),
          publishedAt: row.published_at,
        }
      : null;
  }

  getFlowVersion(id: string, version: number): {
    id: string;
    version: number;
    definition: FlowDefinition;
    publishedAt: number | null;
  } | null {
    const row = this.one<{ definition_json: string; published_at: number | null }>(
      "SELECT definition_json, published_at FROM flow_versions WHERE flow_id = ? AND version = ?",
      id,
      version,
    );
    return row
      ? {
          id,
          version,
          definition: this.deserializeFlowDefinition(row.definition_json),
          publishedAt: row.published_at,
        }
      : null;
  }

  createFlow(definition: FlowDefinition): string {
    const id = randomUUID();
    const now = Date.now();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare(
          `INSERT INTO flows
            (id, name, slug, enabled, is_default, active_version, draft_version, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 1, 1, ?, ?)`,
        )
        .run(
          id,
          definition.name,
          definition.slug,
          definition.enabled ? 1 : 0,
          definition.isDefault ? 1 : 0,
          now,
          now,
        );
      this.db
        .prepare(
          `INSERT INTO flow_versions
            (id, flow_id, version, definition_json, created_at, published_at)
           VALUES (?, ?, 1, ?, ?, ?)`,
        )
        .run(randomUUID(), id, this.serializeFlowDefinition(definition), now, now);
      if (definition.isDefault) this.clearOtherDefaults(id);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    this.event("flow.created", { id, name: definition.name });
    return id;
  }

  createFlowDraft(definition: FlowDefinition): string {
    const id = randomUUID();
    const now = Date.now();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare(
          `INSERT INTO flows
            (id, name, slug, enabled, is_default, active_version, draft_version, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 0, 1, ?, ?)`,
        )
        .run(
          id,
          definition.name,
          definition.slug,
          definition.enabled ? 1 : 0,
          definition.isDefault ? 1 : 0,
          now,
          now,
        );
      this.db
        .prepare(
          `INSERT INTO flow_versions
            (id, flow_id, version, definition_json, created_at, published_at)
           VALUES (?, ?, 1, ?, ?, NULL)`,
        )
        .run(randomUUID(), id, this.serializeFlowDefinition(definition), now);
      if (definition.isDefault) this.clearOtherDefaults(id);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    this.event("flow.draft_created", { id, name: definition.name });
    return id;
  }

  saveFlowDraft(id: string, definition: FlowDefinition): number {
    const flow = this.one<{ draft_version: number }>(
      "SELECT draft_version FROM flows WHERE id = ?",
      id,
    );
    if (!flow) throw new Error("Flow not found");
    const version = flow.draft_version + 1;
    const now = Date.now();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare(
          `INSERT INTO flow_versions
            (id, flow_id, version, definition_json, created_at, published_at)
           VALUES (?, ?, ?, ?, ?, NULL)`,
        )
        .run(randomUUID(), id, version, this.serializeFlowDefinition(definition), now);
      this.db
        .prepare(
          `UPDATE flows SET name = ?, slug = ?, enabled = ?, is_default = ?,
           draft_version = ?, updated_at = ? WHERE id = ?`,
        )
        .run(
          definition.name,
          definition.slug,
          definition.enabled ? 1 : 0,
          definition.isDefault ? 1 : 0,
          version,
          now,
          id,
        );
      if (definition.isDefault) this.clearOtherDefaults(id);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    this.event("flow.draft_saved", { id, version });
    return version;
  }

  publishFlow(id: string): number {
    const flow = this.one<{ draft_version: number }>(
      "SELECT draft_version FROM flows WHERE id = ?",
      id,
    );
    if (!flow) throw new Error("Flow not found");
    const now = Date.now();
    this.db
      .prepare("UPDATE flow_versions SET published_at = ? WHERE flow_id = ? AND version = ?")
      .run(now, id, flow.draft_version);
    this.db
      .prepare("UPDATE flows SET active_version = ?, updated_at = ? WHERE id = ?")
      .run(flow.draft_version, now, id);
    this.event("flow.published", { id, version: flow.draft_version });
    return flow.draft_version;
  }

  matchFlow(body: string): { id: string; version: number; definition: FlowDefinition } | null {
    let fallback: { id: string; version: number; definition: FlowDefinition } | null = null;
    for (const flow of this.listFlows()) {
      const active = this.getFlow(flow.id, "active");
      if (!active?.definition.enabled) continue;
      if (active.definition.isDefault) {
        fallback = { id: flow.id, version: active.version, definition: active.definition };
      }
      if (matchesAny(body, active.definition.activationRules)) {
        return { id: flow.id, version: active.version, definition: active.definition };
      }
    }
    return fallback;
  }

  recordInbound(envelope: InboundEnvelope): { duplicate: boolean; conversation: ConversationRecord } {
    const existing = this.one<{ conversation_id: string }>(
      "SELECT conversation_id FROM inbound_dedupe WHERE provider_message_id = ?",
      envelope.providerMessageId,
    );
    if (existing) {
      const conversation = this.getConversation(existing.conversation_id);
      if (!conversation) throw new Error("Duplicate points to missing conversation");
      return { duplicate: true, conversation };
    }

    const normalized = normalizeContact(envelope.contactRef);
    const hash = this.privacy.hash(normalized);
    let conversation = this.one<{ id: string }>(
      "SELECT id FROM conversations WHERE contact_hash = ? ORDER BY updated_at DESC LIMIT 1",
      hash,
    );
    if (!conversation) {
      const flow = this.matchFlow(envelope.body);
      const id = randomUUID();
      const domain = newConversation(
        id,
        flow ? `${flow.definition.slug}:v${flow.version}` : "unassigned",
      );
      this.db
        .prepare(
          `INSERT INTO conversations
            (id, contact_hash, contact_cipher, contact_masked, display_name, flow_id, flow_version,
             state, domain_json, human_control, last_message_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
        )
        .run(
          id,
          hash,
          this.privacy.encrypt(normalized),
          this.privacy.mask(normalized),
          envelope.displayName ?? null,
          flow?.id ?? null,
          flow?.version ?? null,
          domain.state,
          JSON.stringify(domain),
          envelope.at,
          envelope.at,
          envelope.at,
        );
      conversation = { id };
    }

    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare(
          `INSERT INTO messages
            (id, conversation_id, provider_message_id, direction, type, body, status, created_at)
           VALUES (?, ?, ?, 'inbound', ?, ?, 'received', ?)`,
        )
        .run(
          randomUUID(),
          conversation.id,
          envelope.providerMessageId,
          envelope.type,
          envelope.body,
          envelope.at,
        );
      this.db
        .prepare(
          "INSERT INTO inbound_dedupe (provider_message_id, conversation_id, received_at) VALUES (?, ?, ?)",
        )
        .run(envelope.providerMessageId, conversation.id, envelope.at);
      if (envelope.mediaPath && envelope.mediaSha256) {
        this.db
          .prepare(
            `INSERT OR IGNORE INTO inbound_media
              (provider_message_id, conversation_id, media_path, media_sha256, mime_type, created_at)
             VALUES (?, ?, ?, ?, ?, ?)`,
          )
          .run(
            envelope.providerMessageId,
            conversation.id,
            envelope.mediaPath,
            envelope.mediaSha256,
            envelope.mimeType ?? "application/octet-stream",
            envelope.at,
          );
      }
      this.db
        .prepare("UPDATE conversations SET last_message_at = ?, updated_at = ? WHERE id = ?")
        .run(envelope.at, envelope.at, conversation.id);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    this.event("message.inbound", { conversationId: conversation.id, type: envelope.type });
    const record = this.getConversation(conversation.id);
    if (!record) throw new Error("Conversation missing after insert");
    return { duplicate: false, conversation: record };
  }

  updateConversationDomain(id: string, domain: Conversation): void {
    this.db
      .prepare("UPDATE conversations SET state = ?, domain_json = ?, updated_at = ? WHERE id = ?")
      .run(domain.state, JSON.stringify(domain), Date.now(), id);
  }

  listConversations(): Array<Omit<ConversationRecord, "contactRef" | "domain"> & { unread: number }> {
    return this.all<{
      id: string;
      contact_masked: string;
      display_name: string | null;
      flow_id: string | null;
      flow_version: number | null;
      state: Conversation["state"];
      human_control: number;
      last_message_at: number;
      created_at: number;
      updated_at: number;
      unread: number;
    }>(
      `SELECT c.id, c.contact_masked, c.display_name, c.flow_id, c.flow_version, c.state,
              c.human_control, c.last_message_at, c.created_at, c.updated_at,
              SUM(CASE WHEN m.direction = 'inbound' AND m.status = 'received' THEN 1 ELSE 0 END) AS unread
       FROM conversations c
       LEFT JOIN messages m ON m.conversation_id = c.id
       GROUP BY c.id
       ORDER BY c.last_message_at DESC`,
    ).map((row) => ({
      id: row.id,
      contactMasked: row.contact_masked,
      displayName: row.display_name,
      flowId: row.flow_id,
      flowVersion: row.flow_version,
      state: row.state,
      humanControl: row.human_control === 1,
      lastMessageAt: row.last_message_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      unread: row.unread,
    }));
  }

  getConversation(id: string): ConversationRecord | null {
    const row = this.one<{
      id: string;
      contact_cipher: string;
      contact_masked: string;
      display_name: string | null;
      flow_id: string | null;
      flow_version: number | null;
      state: Conversation["state"];
      domain_json: string;
      human_control: number;
      last_message_at: number;
      created_at: number;
      updated_at: number;
    }>("SELECT * FROM conversations WHERE id = ?", id);
    return row
      ? {
          id: row.id,
          contactRef: this.privacy.decrypt(row.contact_cipher),
          contactMasked: row.contact_masked,
          displayName: row.display_name,
          flowId: row.flow_id,
          flowVersion: row.flow_version,
          state: row.state,
          domain: JSON.parse(row.domain_json),
          humanControl: row.human_control === 1,
          lastMessageAt: row.last_message_at,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
        }
      : null;
  }

  getConversationDetail(id: string): unknown {
    const conversation = this.getConversation(id);
    if (!conversation) return null;
    const { contactRef: _hidden, ...safeConversation } = conversation;
    return {
      conversation: safeConversation,
      messages: this.all(
        `SELECT id, direction, type, body, status, created_at AS createdAt
         FROM messages WHERE conversation_id = ? ORDER BY created_at ASC`,
        id,
      ),
      events: this.all(
        `SELECT id, type, payload_json AS payload, created_at AS createdAt
         FROM events WHERE conversation_id = ? ORDER BY created_at ASC`,
        id,
      ).map((row: any) => ({ ...row, payload: JSON.parse(row.payload) })),
      outbox: this.all(
        `SELECT id, kind, payload_json AS payload, status, scheduled_at AS scheduledAt,
                created_at AS createdAt, sent_at AS sentAt, last_error AS lastError
         FROM outbox WHERE conversation_id = ? ORDER BY created_at ASC`,
        id,
      ).map((row: any) => ({ ...row, payload: JSON.parse(row.payload) })),
    };
  }

  getRecentMessages(
    conversationId: string,
    limit = 10,
  ): Array<{ direction: "inbound" | "outbound"; body: string }> {
    return this.all<{ direction: "inbound" | "outbound"; body: string }>(
      `SELECT direction, body FROM messages
       WHERE conversation_id = ? ORDER BY created_at DESC LIMIT ?`,
      conversationId,
      limit,
    ).reverse();
  }

  getInboundMedia(providerMessageId: string): {
    path: string;
    mediaSha256: string;
    mimeType: string;
  } | null {
    const row = this.one<{
      media_path: string;
      media_sha256: string;
      mime_type: string;
    }>(
      `SELECT media_path, media_sha256, mime_type
       FROM inbound_media WHERE provider_message_id = ?`,
      providerMessageId,
    );
    return row
      ? { path: row.media_path, mediaSha256: row.media_sha256, mimeType: row.mime_type }
      : null;
  }

  getApprovedReceiptHashes(): string[] {
    return this.all<{ domain_json: string }>(
      `SELECT domain_json FROM conversations
       WHERE state IN ('RECEIPT_APPROVED', 'RECONCILED')`,
    ).flatMap((row) => {
      const domain = JSON.parse(row.domain_json) as Conversation;
      return domain.receivedReceiptHashes;
    });
  }

  setHumanControl(id: string, enabled: boolean): void {
    this.db
      .prepare("UPDATE conversations SET human_control = ?, updated_at = ? WHERE id = ?")
      .run(enabled ? 1 : 0, Date.now(), id);
    if (enabled) {
      this.cancelConversationJobs(id, "human_control");
      this.db
        .prepare(
          `UPDATE outbox SET status = 'cancelled', last_error = 'human_control'
           WHERE conversation_id = ? AND status IN ('draft', 'approved')`,
        )
        .run(id);
    }
    this.event("conversation.human_control", { conversationId: id, enabled }, id);
  }

  addOutbox(
    conversationId: string,
    kind: string,
    payload: unknown,
    dedupeKey: string,
    scheduledAt = Date.now(),
  ): string | null {
    const id = randomUUID();
    try {
      this.db
        .prepare(
          `INSERT INTO outbox
            (id, conversation_id, kind, payload_json, dedupe_key, status, scheduled_at, created_at)
           VALUES (?, ?, ?, ?, ?, 'draft', ?, ?)`,
        )
        .run(id, conversationId, kind, JSON.stringify(payload), dedupeKey, scheduledAt, Date.now());
      this.event("outbox.created", { id, conversationId, kind }, conversationId);
      return id;
    } catch (error) {
      if (String(error).includes("UNIQUE")) return null;
      throw error;
    }
  }

  listOutbox(status?: string): unknown[] {
    const where = status ? "WHERE o.status = ?" : "";
    return this.all<any>(
      `SELECT o.id, o.conversation_id AS conversationId, c.contact_masked AS contactMasked,
              c.display_name AS displayName, o.kind, o.payload_json AS payload,
              o.status, o.scheduled_at AS scheduledAt, o.created_at AS createdAt,
              o.sent_at AS sentAt, o.last_error AS lastError
       FROM outbox o JOIN conversations c ON c.id = o.conversation_id
       ${where} ORDER BY o.scheduled_at ASC`,
      ...(status ? [status] : []),
    ).map((row) => ({ ...row, payload: JSON.parse(row.payload) }));
  }

  getOutbox(id: string): any | null {
    const row = this.one<any>("SELECT * FROM outbox WHERE id = ?", id);
    return row ? { ...row, payload: JSON.parse(row.payload_json) } : null;
  }

  updateOutboxStatus(id: string, status: string, error?: string): void {
    this.db
      .prepare(
        `UPDATE outbox SET status = ?, sent_at = CASE WHEN ? = 'sent' THEN ? ELSE sent_at END,
         last_error = ? WHERE id = ?`,
      )
      .run(status, status, Date.now(), error ?? null, id);
    this.event("outbox.updated", { id, status });
  }

  scheduleJob(conversationId: string, type: string, runAt: number, dedupeKey: string): void {
    this.db
      .prepare(
        `INSERT INTO scheduled_jobs
          (id, conversation_id, type, dedupe_key, run_at, status, created_at)
         VALUES (?, ?, ?, ?, ?, 'pending', ?)
         ON CONFLICT(dedupe_key) DO NOTHING`,
      )
      .run(randomUUID(), conversationId, type, dedupeKey, runAt, Date.now());
  }

  dueJobs(now = Date.now()): Array<{ id: string; conversationId: string; type: string; runAt: number }> {
    return this.all<any>(
      `SELECT id, conversation_id AS conversationId, type, run_at AS runAt
       FROM scheduled_jobs WHERE status = 'pending' AND run_at <= ? ORDER BY run_at ASC LIMIT 100`,
      now,
    );
  }

  completeJob(id: string): void {
    this.db.prepare("UPDATE scheduled_jobs SET status = 'completed' WHERE id = ?").run(id);
  }

  cancelConversationJobs(conversationId: string, reason: string): void {
    this.db
      .prepare(
        `UPDATE scheduled_jobs SET status = 'cancelled', cancel_reason = ?
         WHERE conversation_id = ? AND status = 'pending'`,
      )
      .run(reason, conversationId);
  }

  appendMessage(
    conversationId: string,
    direction: "inbound" | "outbound",
    type: string,
    body: string,
    status: string,
  ): void {
    this.db
      .prepare(
        `INSERT INTO messages
          (id, conversation_id, provider_message_id, direction, type, body, status, created_at)
         VALUES (?, ?, NULL, ?, ?, ?, ?, ?)`,
      )
      .run(randomUUID(), conversationId, direction, type, body, status, Date.now());
  }

  event(type: string, payload: unknown, conversationId: string | null = null): void {
    this.db
      .prepare(
        "INSERT INTO events (id, conversation_id, type, payload_json, created_at) VALUES (?, ?, ?, ?, ?)",
      )
      .run(randomUUID(), conversationId, type, JSON.stringify(payload), Date.now());
  }

  summary(): unknown {
    const count = (table: string, where = "") =>
      this.one<{ count: number }>(`SELECT COUNT(*) AS count FROM ${table} ${where}`)?.count ?? 0;
    return {
      conversations: count("conversations"),
      awaiting: count("conversations", "WHERE state LIKE 'AWAITING_%'"),
      outboxDrafts: count("outbox", "WHERE status = 'draft'"),
      humanControl: count("conversations", "WHERE human_control = 1"),
      reconciled: count("conversations", "WHERE state = 'RECONCILED'"),
    };
  }

  expiredReceiptMediaPaths(cutoff: number): string[] {
    return this.all<{ media_path: string }>(
      `SELECT DISTINCT old.media_path
       FROM inbound_media old
       WHERE old.created_at < ?
         AND NOT EXISTS (
           SELECT 1 FROM inbound_media current
           WHERE current.media_path = old.media_path AND current.created_at >= ?
         )`,
      cutoff,
      cutoff,
    ).map((row) => row.media_path);
  }

  purgeExpiredReceiptMediaRows(cutoff: number): number {
    const result = this.db.prepare("DELETE FROM inbound_media WHERE created_at < ?").run(cutoff);
    if (result.changes > 0) {
      this.event("retention.receipt_media_purged", { count: result.changes, cutoff });
    }
    return result.changes;
  }

  close(): void {
    this.db.close();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS allowlist (
        id TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        contact_hash TEXT NOT NULL UNIQUE,
        contact_cipher TEXT NOT NULL,
        contact_masked TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS flows (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        slug TEXT NOT NULL UNIQUE,
        enabled INTEGER NOT NULL DEFAULT 1,
        is_default INTEGER NOT NULL DEFAULT 0,
        active_version INTEGER NOT NULL,
        draft_version INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS flow_versions (
        id TEXT PRIMARY KEY,
        flow_id TEXT NOT NULL REFERENCES flows(id) ON DELETE CASCADE,
        version INTEGER NOT NULL,
        definition_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        published_at INTEGER,
        UNIQUE(flow_id, version)
      );
      CREATE TABLE IF NOT EXISTS conversations (
        id TEXT PRIMARY KEY,
        contact_hash TEXT NOT NULL,
        contact_cipher TEXT NOT NULL,
        contact_masked TEXT NOT NULL,
        display_name TEXT,
        flow_id TEXT REFERENCES flows(id),
        flow_version INTEGER,
        state TEXT NOT NULL,
        domain_json TEXT NOT NULL,
        human_control INTEGER NOT NULL DEFAULT 0,
        last_message_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        provider_message_id TEXT,
        direction TEXT NOT NULL,
        type TEXT NOT NULL,
        body TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS inbound_dedupe (
        provider_message_id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL REFERENCES conversations(id),
        received_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS inbound_media (
        provider_message_id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        media_path TEXT NOT NULL,
        media_sha256 TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS events (
        id TEXT PRIMARY KEY,
        conversation_id TEXT REFERENCES conversations(id) ON DELETE CASCADE,
        type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS outbox (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        kind TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        dedupe_key TEXT NOT NULL UNIQUE,
        status TEXT NOT NULL,
        scheduled_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        sent_at INTEGER,
        last_error TEXT
      );
      CREATE TABLE IF NOT EXISTS scheduled_jobs (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        type TEXT NOT NULL,
        dedupe_key TEXT NOT NULL UNIQUE,
        run_at INTEGER NOT NULL,
        status TEXT NOT NULL,
        cancel_reason TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_conversations_contact_updated
        ON conversations(contact_hash, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_messages_conversation_created
        ON messages(conversation_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_inbound_media_conversation
        ON inbound_media(conversation_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_outbox_status_scheduled
        ON outbox(status, scheduled_at);
      CREATE INDEX IF NOT EXISTS idx_jobs_status_run_at
        ON scheduled_jobs(status, run_at);
      CREATE INDEX IF NOT EXISTS idx_events_conversation_created
        ON events(conversation_id, created_at);
    `);
    const conversationColumns = this.all<{ name: string }>("PRAGMA table_info(conversations)");
    if (!conversationColumns.some((column) => column.name === "flow_version")) {
      this.db.exec("ALTER TABLE conversations ADD COLUMN flow_version INTEGER");
    }
    const pinnedLegacyConversations = this.db
      .prepare(
        `UPDATE conversations
         SET flow_version = (
           SELECT active_version FROM flows WHERE flows.id = conversations.flow_id
         )
         WHERE flow_id IS NOT NULL AND flow_version IS NULL`,
      )
      .run().changes;
    if (pinnedLegacyConversations > 0) {
      this.event("conversation.flow_version_migrated", {
        conversations: pinnedLegacyConversations,
      });
    }
    this.migrateLegacyFlowPayments();
    this.db.exec("PRAGMA optimize");
  }

  private seed(): void {
    const defaults: Record<string, string> = {
      operatingMode: "shadow",
      outboxMode: "preview",
      contactPolicy: process.env.CONTACT_POLICY === "all_inbound" ? "all_inbound" : "allowlist",
      globalKillSwitch: process.env.GLOBAL_KILL_SWITCH === "false" ? "false" : "true",
      sessionId: process.env.OPENWA_SESSION_ID ?? "vibe-wa-qa",
    };
    const setting = this.db.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)");
    for (const [key, value] of Object.entries(defaults)) setting.run(key, value);
    const count = this.one<{ count: number }>("SELECT COUNT(*) AS count FROM flows")?.count ?? 0;
    if (count === 0) {
      this.createFlow({
        ...DEFAULT_COSTURA_FLOW,
        payment: legacyPaymentFromEnvironment(),
      });
    }
    else this.upgradeLegacyDefaultPaymentCopy();
  }

  private migrateLegacyFlowPayments(): void {
    const rows = this.all<{ id: string; definition_json: string }>(
      "SELECT id, definition_json FROM flow_versions",
    );
    const legacyPayment = legacyPaymentFromEnvironment();
    const updates: Array<{ id: string; definition: FlowDefinition }> = [];

    for (const row of rows) {
      const stored = this.parseStoredFlowDefinition(row.definition_json);
      if (this.hasCurrentEncryptedPayment(stored.payment)) continue;
      const hasStoredPayment = stored.payment !== undefined && stored.payment !== null;
      const payment = hasStoredPayment
        ? this.deserializePaymentProfile(stored.payment)
        : legacyPayment;
      updates.push({
        id: row.id,
        definition: withFlowDefaults({ ...stored, payment } as FlowDefinition),
      });
    }

    if (updates.length === 0) return;
    const update = this.db.prepare(
      "UPDATE flow_versions SET definition_json = ? WHERE id = ?",
    );
    const migrate = this.db.transaction(() => {
      for (const item of updates) {
        update.run(this.serializeFlowDefinition(item.definition), item.id);
      }
    });
    migrate();
    this.event("flow.payment_storage_migrated", {
      storageVersion: 1,
      versions: updates.length,
    });
    this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  }

  private serializeFlowDefinition(definition: FlowDefinition): string {
    const normalized = withFlowDefaults(definition);
    const payment = normalizeFlowPayment(normalized.payment);
    const encryptedPayment = Object.fromEntries(
      PAYMENT_FIELDS.map((field) => [
        field,
        `${PAYMENT_STORAGE_PREFIX}${this.privacy.encrypt(payment[field])}`,
      ]),
    );
    return JSON.stringify({ ...normalized, payment: encryptedPayment });
  }

  private deserializeFlowDefinition(serialized: string): FlowDefinition {
    const stored = this.parseStoredFlowDefinition(serialized);
    return withFlowDefaults({
      ...stored,
      payment: this.deserializePaymentProfile(stored.payment),
    } as FlowDefinition);
  }

  private parseStoredFlowDefinition(serialized: string): StoredFlowDefinition {
    const parsed = JSON.parse(serialized) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Stored flow definition is invalid");
    }
    return parsed as StoredFlowDefinition;
  }

  private deserializePaymentProfile(
    stored: StoredPaymentProfile | undefined,
  ): FlowPaymentProfile {
    return normalizeFlowPayment({
      bank: this.deserializePaymentField(stored?.bank),
      holder: this.deserializePaymentField(stored?.holder),
      clabe: this.deserializePaymentField(stored?.clabe),
      destinationLast4: this.deserializePaymentField(stored?.destinationLast4),
    });
  }

  private deserializePaymentField(value: unknown): string {
    const stored = typeof value === "string" ? value : "";
    if (stored.startsWith(PAYMENT_STORAGE_PREFIX)) {
      return this.privacy.decrypt(stored.slice(PAYMENT_STORAGE_PREFIX.length));
    }
    if (stored.startsWith(PAYMENT_STORAGE_NAMESPACE)) {
      throw new Error("Unsupported encrypted payment storage version");
    }
    return stored;
  }

  private hasCurrentEncryptedPayment(
    stored: StoredPaymentProfile | undefined,
  ): boolean {
    return Boolean(
      stored &&
        PAYMENT_FIELDS.every(
          (field) =>
            typeof stored[field] === "string" &&
            stored[field].startsWith(PAYMENT_STORAGE_PREFIX),
        ),
    );
  }

  private upgradeLegacyDefaultPaymentCopy(): void {
    const legacy =
      "Tal como acordamos, puedes hacer la transferencia con los datos bancarios configurados para este flujo. Después mándame el comprobante por aquí.";
    const flow = this.one<{ id: string }>(
      "SELECT id FROM flows WHERE slug = 'costura-acuerdo-v2'",
    );
    if (!flow) return;

    const active = this.getFlow(flow.id, "active");
    const draft = this.getFlow(flow.id, "draft");
    if (!active || !draft || active.definition.copy.paymentInstructions !== legacy) return;

    const expectedRecoveredDraft: FlowDefinition = {
      ...active.definition,
      copy: {
        ...active.definition.copy,
        paymentInstructions: DEFAULT_COSTURA_FLOW.copy.paymentInstructions,
      },
    };
    if (
      draft.version === active.version + 1 &&
      JSON.stringify(draft.definition) === JSON.stringify(expectedRecoveredDraft)
    ) {
      this.publishFlow(flow.id);
      this.event("flow.default_payment_copy_upgraded", {
        fromVersion: active.version,
        toVersion: draft.version,
        recovered: true,
      });
      return;
    }
    if (active.version !== draft.version || draft.definition.copy.paymentInstructions !== legacy) return;

    const definition: FlowDefinition = {
      ...draft.definition,
      copy: {
        ...draft.definition.copy,
        paymentInstructions: DEFAULT_COSTURA_FLOW.copy.paymentInstructions,
      },
    };
    const version = this.saveFlowDraft(flow.id, definition);
    this.publishFlow(flow.id);
    this.event("flow.default_payment_copy_upgraded", {
      fromVersion: draft.version,
      toVersion: version,
    });
  }

  private clearOtherDefaults(id: string): void {
    this.db.prepare("UPDATE flows SET is_default = 0 WHERE id != ?").run(id);
  }

  private one<T>(sql: string, ...values: SqlValue[]): T | null {
    return (this.db.prepare(sql).get(...values) as T | undefined) ?? null;
  }

  private all<T = Record<string, unknown>>(sql: string, ...values: SqlValue[]): T[] {
    return this.db.prepare(sql).all(...values) as T[];
  }
}

export function normalizeContact(value: string): string {
  const trimmed = value.trim();
  const jid = /^(\d+)@(c\.us|lid)$/i.exec(trimmed);
  if (jid) return jid[2]?.toLocaleLowerCase() === "lid" ? `${jid[1]}@lid` : jid[1]!;
  return trimmed.replace(/\D/g, "");
}

function matchesAny(body: string, rules: FlowDefinition["activationRules"]): boolean {
  const normalized = body.trim().toLocaleLowerCase("es-MX");
  return rules.some((rule) => {
    if (!rule.enabled || !rule.value.trim()) return false;
    const value = rule.value.trim().toLocaleLowerCase("es-MX");
    if (rule.mode === "exact") return normalized === value;
    if (rule.mode === "starts_with") return normalized.startsWith(value);
    if (rule.mode === "contains") return normalized.includes(value);
    try {
      return new RegExp(rule.value, "i").test(body);
    } catch {
      return false;
    }
  });
}
