import { pipelineDb } from './pipelineDb.js';

export interface Usage {
  id: string; at: number; tokens: number; inputTokens: number; outputTokens: number; audioSeconds: number;
}
export interface QuotaState {
  cursor: number;
  disabled: string[];
  cooldowns: Record<string, number>;
  events: Record<string, Usage[]>;
  leases: Record<string, number>;
}
export const emptyQuotaState = (): QuotaState => ({ cursor: 0, disabled: [], cooldowns: {}, events: {}, leases: {} });
export interface ProviderStateStore {
  transact<T>(provider: string, action: (state: QuotaState, now: number) => T): Promise<T>;
}

/** Explicit injection for unit tests only. Sharing this object simulates multiple workers. */
export class MemoryProviderStateStore implements ProviderStateStore {
  private states = new Map<string, QuotaState>();
  async transact<T>(provider: string, action: (state: QuotaState, now: number) => T): Promise<T> {
    const state = this.states.get(provider) || emptyQuotaState();
    this.states.set(provider, state);
    return action(state, Date.now());
  }
}

export class PostgresProviderStateStore implements ProviderStateStore {
  async transact<T>(provider: string, action: (state: QuotaState, now: number) => T): Promise<T> {
    const client = await pipelineDb.connect();
    try {
      await client.query('BEGIN');
      await client.query(`INSERT INTO "ProviderState" (id, data) VALUES ($1, $2::jsonb) ON CONFLICT DO NOTHING`,
        [provider, JSON.stringify(emptyQuotaState())]);
      const result = await client.query(`SELECT data, extract(epoch from clock_timestamp()) * 1000 AS now
        FROM "ProviderState" WHERE id=$1 FOR UPDATE`, [provider]);
      const state = result.rows[0].data as QuotaState;
      const value = action(state, Number(result.rows[0].now));
      await client.query(`UPDATE "ProviderState" SET data=$2::jsonb WHERE id=$1`, [provider, JSON.stringify(state)]);
      await client.query('COMMIT');
      return value;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally { client.release(); }
  }
}
