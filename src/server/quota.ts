import { DurableObject } from 'cloudflare:workers';
import type { AppEnv, CreationQuota } from './config';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS created (
  day TEXT NOT NULL,
  client TEXT NOT NULL,
  count INTEGER NOT NULL,
  PRIMARY KEY (day, client)
) WITHOUT ROWID;
`;

/** The row that counts every board created that day. Client keys are hex, so it cannot collide. */
const TOTAL = '*';

export type QuotaVerdict = { ok: true } | { ok: false; scope: 'client' | 'total' };

/**
 * Counts boards created per client per UTC day, and in total. A single instance
 * serves the whole deployment; board creation is rare enough that one object is
 * plenty. Clients are stored as a salted hash, never as an address, and rows
 * from earlier days are deleted as soon as a new day starts.
 */
export class BoardQuota extends DurableObject<AppEnv> {
  constructor(ctx: DurableObjectState, env: AppEnv) {
    super(ctx, env);
    ctx.storage.sql.exec(SCHEMA);
  }

  async take(client: string, day: string, quota: CreationQuota): Promise<QuotaVerdict> {
    const sql = this.ctx.storage.sql;
    sql.exec('DELETE FROM created WHERE day <> ?', day);
    const count = (key: string) =>
      sql.exec<{ count: number }>('SELECT count FROM created WHERE day = ? AND client = ?', day, key).toArray()[0]
        ?.count ?? 0;
    if (count(client) >= quota.perClient) return { ok: false, scope: 'client' };
    if (count(TOTAL) >= quota.total) return { ok: false, scope: 'total' };
    for (const key of [client, TOTAL]) {
      sql.exec(
        'INSERT INTO created (day, client, count) VALUES (?, ?, 1) ON CONFLICT (day, client) DO UPDATE SET count = count + 1',
        day,
        key,
      );
    }
    return { ok: true };
  }
}
