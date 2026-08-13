import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

export class LocalPrivacy {
  private readonly key: Buffer;

  constructor(keyPath = process.env.LOCAL_ENCRYPTION_KEY_PATH ?? "./data/app.key") {
    const absolute = resolve(keyPath);
    mkdirSync(dirname(absolute), { recursive: true });
    if (!existsSync(absolute)) {
      writeFileSync(absolute, randomBytes(32), { mode: 0o600 });
    }
    this.key = readFileSync(absolute);
    if (this.key.length !== 32) {
      throw new Error("LOCAL_ENCRYPTION_KEY_PATH must contain exactly 32 bytes");
    }
  }

  hash(value: string): string {
    return createHash("sha256").update(value).digest("hex");
  }

  encrypt(value: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    const encrypted = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    return Buffer.concat([iv, tag, encrypted]).toString("base64url");
  }

  decrypt(value: string): string {
    const payload = Buffer.from(value, "base64url");
    const iv = payload.subarray(0, 12);
    const tag = payload.subarray(12, 28);
    const encrypted = payload.subarray(28);
    const decipher = createDecipheriv("aes-256-gcm", this.key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString("utf8");
  }

  mask(value: string): string {
    const digits = value.replace(/\D/g, "");
    return digits.length <= 4 ? "••••" : `•••• ${digits.slice(-4)}`;
  }
}
