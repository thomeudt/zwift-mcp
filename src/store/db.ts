import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { createCipheriv, createDecipheriv, randomBytes, createHash } from 'node:crypto';
import type { Config } from '../config.js';

export const random = () => randomBytes(32).toString('base64url');
export const hash = (s: string) => createHash('sha256').update(s).digest('base64url');
export const now = () => Math.floor(Date.now() / 1000);

export class Store {
  readonly db: Database.Database;
  private key: Buffer;
  constructor(config: Config) {
    const path = config.DB_PATH;
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.key = Buffer.from(config.TOKEN_ENC_KEY, 'base64');
    this.db = new Database(path);
    this.db.pragma('journal_mode = WAL');
    this.db.exec(`CREATE TABLE IF NOT EXISTS records (
 namespace TEXT, id TEXT, body TEXT NOT NULL, expires INTEGER,
 PRIMARY KEY(namespace,id));
 CREATE INDEX IF NOT EXISTS expiry ON records(expires) WHERE expires IS NOT NULL;`);
  }
  put(ns: string, id: string, value: unknown, ttl?: number) {
    this.db.prepare('DELETE FROM records WHERE expires <= ?').run(now());
    this.db
      .prepare('INSERT OR REPLACE INTO records VALUES (?,?,?,?)')
      .run(ns, id, JSON.stringify(value), ttl ? now() + ttl : null);
  }
  get<T>(ns: string, id: string, take = false): T | undefined {
    const where = ' WHERE namespace=? AND id=? AND (expires IS NULL OR expires>?)';
    const row = this.db
      .prepare(
        take
          ? 'DELETE FROM records' + where + ' RETURNING body'
          : 'SELECT body FROM records' + where,
      )
      .get(ns, id, now()) as { body: string } | undefined;
    return row ? JSON.parse(row.body) : undefined;
  }
  seal(sub: string, value: string) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    cipher.setAAD(Buffer.from(sub));
    return Buffer.concat([
      iv,
      cipher.update(value, 'utf8'),
      cipher.final(),
      cipher.getAuthTag(),
    ]).toString('base64');
  }
  open(sub: string, encrypted: string) {
    const bytes = Buffer.from(encrypted, 'base64');
    const decipher = createDecipheriv('aes-256-gcm', this.key, bytes.subarray(0, 12));
    decipher.setAAD(Buffer.from(sub));
    decipher.setAuthTag(bytes.subarray(-16));
    return Buffer.concat([decipher.update(bytes.subarray(12, -16)), decipher.final()]).toString(
      'utf8',
    );
  }
}
