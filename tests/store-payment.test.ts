import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { Store } from "../apps/api/src/store.js";

const PAYMENT_ENV_KEYS = [
  "PAYMENT_BANK",
  "PAYMENT_HOLDER",
  "PAYMENT_CLABE",
  "PAYMENT_DESTINATION_LAST4",
] as const;
const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("encrypted payment profile persistence", () => {
  it("encrypts every field in newly saved flow versions and decrypts it on read", () => {
    withPaymentEnvironment({}, () => {
      const fixture = testStore();
      const flow = fixture.store.listFlows()[0]!;
      const draft = fixture.store.getFlow(flow.id, "draft")!;
      draft.definition.payment = legacyProfile();
      const version = fixture.store.saveFlowDraft(flow.id, draft.definition);
      fixture.store.close();

      const stored = readStoredDefinition(fixture.databasePath, version);
      expectEncryptedPayment(stored.payment);
      expect(JSON.stringify(stored)).not.toContain(legacyProfile().bank);
      expect(JSON.stringify(stored)).not.toContain(legacyProfile().holder);
      expect(JSON.stringify(stored)).not.toContain(legacyProfile().clabe);

      const reopened = new Store(fixture.databasePath, fixture.keyPath);
      expect(reopened.getFlow(flow.id, "draft")?.definition.payment).toEqual(legacyProfile());
      reopened.close();
    });
  });

  it("imports legacy PAYMENT_* values once when an old definition has no payment object", () => {
    withPaymentEnvironment({}, () => {
      const fixture = testStore();
      const flow = fixture.store.listFlows()[0]!;
      fixture.store.close();

      rewriteStoredDefinition(fixture.databasePath, 1, (definition) => {
        delete definition.payment;
      });

      withPaymentEnvironment(
        {
          PAYMENT_BANK: legacyProfile().bank,
          PAYMENT_HOLDER: legacyProfile().holder,
          PAYMENT_CLABE: legacyProfile().clabe,
          PAYMENT_DESTINATION_LAST4: `0000,${legacyProfile().destinationLast4}`,
        },
        () => {
          const migrated = new Store(fixture.databasePath, fixture.keyPath);
          expect(migrated.getFlow(flow.id, "active")?.definition.payment).toEqual(
            legacyProfile(),
          );
          migrated.close();
        },
      );

      const encrypted = readStoredDefinition(fixture.databasePath, 1);
      expectEncryptedPayment(encrypted.payment);
      const serializedAfterMigration = JSON.stringify(encrypted);

      withPaymentEnvironment(
        {
          PAYMENT_BANK: "Otro banco",
          PAYMENT_HOLDER: "Otro titular",
          PAYMENT_CLABE: "000000000000000000",
          PAYMENT_DESTINATION_LAST4: "0000",
        },
        () => {
          const reopened = new Store(fixture.databasePath, fixture.keyPath);
          expect(reopened.getFlow(flow.id, "active")?.definition.payment).toEqual(
            legacyProfile(),
          );
          reopened.close();
        },
      );

      expect(JSON.stringify(readStoredDefinition(fixture.databasePath, 1))).toBe(
        serializedAfterMigration,
      );
    });
  });

  it("migrates an existing plaintext payment object without overriding it from env", () => {
    withPaymentEnvironment({}, () => {
      const fixture = testStore();
      const flow = fixture.store.listFlows()[0]!;
      fixture.store.close();
      rewriteStoredDefinition(fixture.databasePath, 1, (definition) => {
        definition.payment = legacyProfile();
      });

      withPaymentEnvironment(
        {
          PAYMENT_BANK: "Banco global obsoleto",
          PAYMENT_HOLDER: "Titular global obsoleto",
          PAYMENT_CLABE: "000000000000000000",
          PAYMENT_DESTINATION_LAST4: "0000",
        },
        () => {
          const migrated = new Store(fixture.databasePath, fixture.keyPath);
          expect(migrated.getFlow(flow.id, "active")?.definition.payment).toEqual(
            legacyProfile(),
          );
          migrated.close();
        },
      );

      const stored = readStoredDefinition(fixture.databasePath, 1);
      expectEncryptedPayment(stored.payment);
      expect(JSON.stringify(stored)).not.toContain(legacyProfile().clabe);
      expectPaymentAbsentFromDatabaseFiles(fixture.databasePath, legacyProfile());
    });
  });

  it("pins legacy conversations before a flow can change payment accounts", () => {
    withPaymentEnvironment({}, () => {
      const fixture = testStore();
      const recorded = fixture.store.recordInbound({
        providerMessageId: "legacy-flow-pin",
        contactRef: "5215551000094",
        body: "costura",
        type: "text",
        at: 1_000,
      });
      expect(recorded.conversation.flowVersion).toBe(1);
      fixture.store.close();

      const database = new Database(fixture.databasePath);
      database
        .prepare("UPDATE conversations SET flow_version = NULL WHERE id = ?")
        .run(recorded.conversation.id);
      database.close();

      const migrated = new Store(fixture.databasePath, fixture.keyPath);
      expect(migrated.getConversation(recorded.conversation.id)?.flowVersion).toBe(1);
      migrated.close();
    });
  });
});

function legacyProfile() {
  return {
    bank: "Banco Legacy",
    holder: "Titular Legacy",
    clabe: "032180000118359719",
    destinationLast4: "9719",
  };
}

function testStore() {
  const directory = mkdtempSync(join(tmpdir(), "vibe-payment-store-"));
  temporaryDirectories.push(directory);
  const databasePath = join(directory, "test.sqlite");
  const keyPath = join(directory, "test.key");
  return {
    databasePath,
    keyPath,
    store: new Store(databasePath, keyPath),
  };
}

function readStoredDefinition(databasePath: string, version: number): Record<string, any> {
  const database = new Database(databasePath, { readonly: true });
  try {
    const row = database
      .prepare("SELECT definition_json FROM flow_versions WHERE version = ?")
      .get(version) as { definition_json: string } | undefined;
    if (!row) throw new Error(`Missing flow version ${version}`);
    return JSON.parse(row.definition_json);
  } finally {
    database.close();
  }
}

function rewriteStoredDefinition(
  databasePath: string,
  version: number,
  mutate: (definition: Record<string, any>) => void,
): void {
  const database = new Database(databasePath);
  try {
    const row = database
      .prepare("SELECT definition_json FROM flow_versions WHERE version = ?")
      .get(version) as { definition_json: string } | undefined;
    if (!row) throw new Error(`Missing flow version ${version}`);
    const definition = JSON.parse(row.definition_json) as Record<string, any>;
    mutate(definition);
    database
      .prepare("UPDATE flow_versions SET definition_json = ? WHERE version = ?")
      .run(JSON.stringify(definition), version);
  } finally {
    database.close();
  }
}

function expectEncryptedPayment(payment: unknown): void {
  expect(payment).toBeTruthy();
  const values = Object.values(payment as Record<string, unknown>);
  expect(values).toHaveLength(4);
  for (const value of values) {
    expect(value).toEqual(expect.stringMatching(/^vibe-flow-payment:v1:/));
  }
}

function expectPaymentAbsentFromDatabaseFiles(
  databasePath: string,
  payment: ReturnType<typeof legacyProfile>,
): void {
  for (const path of [databasePath, `${databasePath}-wal`, `${databasePath}-shm`]) {
    if (!existsSync(path)) continue;
    const bytes = readFileSync(path);
    expect(bytes.includes(Buffer.from(payment.bank))).toBe(false);
    expect(bytes.includes(Buffer.from(payment.holder))).toBe(false);
    expect(bytes.includes(Buffer.from(payment.clabe))).toBe(false);
  }
}

function withPaymentEnvironment<T>(
  values: Partial<Record<(typeof PAYMENT_ENV_KEYS)[number], string>>,
  run: () => T,
): T {
  const previous = Object.fromEntries(
    PAYMENT_ENV_KEYS.map((key) => [key, process.env[key]]),
  ) as Record<(typeof PAYMENT_ENV_KEYS)[number], string | undefined>;
  for (const key of PAYMENT_ENV_KEYS) {
    const value = values[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return run();
  } finally {
    for (const key of PAYMENT_ENV_KEYS) {
      const value = previous[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}
