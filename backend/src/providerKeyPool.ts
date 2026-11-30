import { createHash, randomUUID } from 'node:crypto';
import { getEncoding } from 'js-tiktoken';
import { MemoryProviderStateStore, PostgresProviderStateStore, type ProviderStateStore, type Usage } from './providerStateStore.js';

export type ProviderPoolName = 'google' | 'groq' | 'groq-audio';
export interface ProviderPoolLimits {
  quotaScope: 'shared' | 'per-project' | 'per-organization';
  requestsPerMinute: number; tokensPerMinute: number; requestsPerDay: number; tokensPerDay: number;
  inputTokensPerMinute?: number; outputTokensPerMinute?: number;
  audioSecondsPerHour?: number; audioSecondsPerDay?: number;
  concurrency: number; maxAttempts: number; maxQueueWaitMs: number; baseCooldownMs: number;
  minuteWindowMs?: number; dayWindowMs?: number;
}
export interface Credential { apiKey: string; group: string }
export interface ProviderPoolSnapshot {
  provider: ProviderPoolName; configuredKeys: number; configuredGroups: number;
  availableKeys: number; coolingKeys: number; disabledKeys: number; providerCooldownMs: number;
  activeRequests: number; queuedRequests: number; limits: ProviderPoolLimits;
}
export interface PoolExecutionOptions<T = unknown> {
  estimatedTokens?: number; inputTokens?: number; outputTokens?: number; audioSeconds?: number;
  model?: string; operation?: string;
  usage?: (result: T) => Partial<Pick<Usage, 'tokens' | 'inputTokens' | 'outputTokens' | 'audioSeconds'>>;
}
export class ProviderHttpError extends Error {
  constructor(message: string, public readonly status: number, public readonly headers?: Headers | Record<string, string>) {
    super(message); this.name = 'ProviderHttpError';
  }
}
export class ProviderPoolExhaustedError extends Error {
  constructor(public readonly provider: ProviderPoolName, message: string, public readonly retryAfterMs = 60_000) {
    super(message); this.name = 'ProviderPoolExhaustedError';
  }
}
export class ProviderRequestTooLargeError extends Error {}
const id = (value: string) => createHash('sha256').update(value).digest('hex');
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
function number(value: string | undefined, fallback: number, minimum = 0): number {
  if (value === undefined || value.trim() === '') return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < minimum) throw new Error('Invalid provider numeric limit');
  return parsed;
}
function parseKeys(value?: string): string[] {
  if (!value?.trim()) return [];
  const values = value.trim().startsWith('[') ? JSON.parse(value) : value.split(/[\r\n,;]+/);
  if (!Array.isArray(values) || values.some(v => typeof v !== 'string')) throw new Error('API keys must be a string array');
  return values.map(v => v.trim().replace(/^["']|["']$/g, '')).filter(Boolean);
}
export function loadProviderCredentials(provider: ProviderPoolName, env = process.env): Credential[] {
  const prefix = provider === 'google' ? 'GOOGLE' : 'GROQ';
  const configured = env[`${prefix}_CREDENTIALS`];
  if (configured) {
    const entries = JSON.parse(configured);
    if (!Array.isArray(entries)) throw new Error(`${prefix}_CREDENTIALS must be an array`);
    const seen = new Map<string, string>();
    for (const entry of entries) {
      if (typeof entry.apiKey !== 'string' || !entry.apiKey.trim() || typeof entry.group !== 'string' || !entry.group.trim()) {
        throw new Error(`${prefix}_CREDENTIALS entries require apiKey and project/organization group`);
      }
      const key = entry.apiKey.trim(); const group = entry.group.trim();
      if (seen.has(key) && seen.get(key) !== group) throw new Error('One key cannot belong to multiple quota groups');
      seen.set(key, group);
    }
    return [...seen].map(([apiKey, group]) => ({ apiKey, group }));
  }
  const values = provider === 'google'
    ? [env.GOOGLE_API_KEYS, env.GEMINI_API_KEYS, env.GOOGLE_AI_STUDIO_API_KEYS, env.GOOGLE_API_KEY, env.GEMINI_API_KEY, env.GOOGLE_AI_STUDIO_API_KEY]
    : [env.GROQ_API_KEYS, env.GROQ_API_KEY];
  const scope = env[`${prefix}_QUOTA_SCOPE`];
  // Without explicit ownership configuration, assume shared quota, never multiply it.
  return [...new Set(values.flatMap(parseKeys))].map(apiKey => ({ apiKey,
    group: scope === 'per-project' || scope === 'per-organization' ? id(apiKey) : 'shared' }));
}
export const loadProviderKeys = (provider: ProviderPoolName, env = process.env) => loadProviderCredentials(provider, env).map(c => c.apiKey);
export function loadProviderLimits(provider: ProviderPoolName, env = process.env): ProviderPoolLimits {
  const google = provider === 'google'; const audio = provider === 'groq-audio';
  const prefix = google ? 'GOOGLE' : audio ? 'GROQ_AUDIO' : 'GROQ';
  const n = (suffix: string, fallback: number, min = 0) => number(env[`${prefix}_${suffix}`], fallback, min);
  return {
    quotaScope: env[`${google ? 'GOOGLE' : 'GROQ'}_QUOTA_SCOPE`] === 'shared' ? 'shared' : google ? 'per-project' : 'per-organization',
    requestsPerMinute: n('RPM', google ? 4 : audio ? 18 : 27),
    requestsPerDay: n('RPD', google ? 18 : audio ? 1800 : 900),
    tokensPerMinute: n('TPM', google ? 225000 : audio ? 0 : 7200),
    tokensPerDay: n('TPD', google || audio ? 0 : 180000),
    inputTokensPerMinute: n('ITPM', 0), outputTokensPerMinute: n('OTPM', 0),
    audioSecondsPerHour: n('ASH', audio ? 6480 : 0), audioSecondsPerDay: n('ASD', audio ? 25920 : 0),
    concurrency: n('CONCURRENCY', 1, 1),
    maxAttempts: number(env[`${google ? 'GOOGLE' : 'GROQ'}_MAX_ATTEMPTS`] ?? env.PROVIDER_MAX_ATTEMPTS, 20, 1),
    maxQueueWaitMs: number(env.PROVIDER_MAX_QUEUE_WAIT_MS, 120000, 1),
    baseCooldownMs: number(env.PROVIDER_BASE_COOLDOWN_MS, 2000, 1),
  };
}
export function readRetryAfter(error: any): number | undefined {
  const headers = error?.headers;
  const value = typeof headers?.get === 'function' ? headers.get('retry-after') :
    Object.entries(headers || {}).find(([key]) => key.toLowerCase() === 'retry-after')?.[1];
  if (value === undefined || value === null) return undefined;
  const seconds = Number(value);
  return Number.isFinite(seconds) ? Math.max(0, seconds * 1000) : Math.max(0, Date.parse(String(value)) - Date.now()) || undefined;
}
export function providerRetryable(error: any): boolean {
  const status = Number(error?.status ?? error?.statusCode ?? error?.code);
  return [408, 409, 429].includes(status) || status >= 500 ||
    ['AbortError', 'TimeoutError', 'APIConnectionError', 'APIConnectionTimeoutError'].includes(error?.name) ||
    ['ETIMEDOUT', 'ECONNRESET', 'ENOTFOUND', 'ECONNREFUSED'].includes(error?.code) ||
    (error instanceof TypeError && /fetch failed/i.test(error.message));
}
export class ProviderKeyPool {
  private readonly credentials: Credential[];
  private queued = 0;
  constructor(public readonly provider: ProviderPoolName, keys: (string | Credential)[], public readonly limits: ProviderPoolLimits,
    private readonly store: ProviderStateStore = new MemoryProviderStateStore(),
    private readonly modelLimits: Record<string, Partial<ProviderPoolLimits> & { quotaGroup?: string }> = {}) {
    this.credentials = keys.map(k => typeof k === 'string'
      ? { apiKey: k, group: limits.quotaScope === 'shared' ? 'shared' : id(k) } : k);
    if (!keys.length) throw new ProviderPoolExhaustedError(provider, `No ${provider} API keys configured.`, 300000);
  }
  async snapshot(): Promise<ProviderPoolSnapshot> {
    return this.store.transact(this.provider, (state, now) => {
      const disabled = this.credentials.filter(c => state.disabled.includes(id(c.apiKey))).length;
      const cooling = this.credentials.filter(c => Object.entries(state.cooldowns).some(([bucket, until]) =>
        bucket.startsWith(id(c.group) + ':') && until > now)).length;
      return { provider: this.provider, configuredKeys: this.credentials.length,
        configuredGroups: new Set(this.credentials.map(c => c.group)).size,
        availableKeys: this.credentials.filter(c => !state.disabled.includes(id(c.apiKey)) &&
          !Object.entries(state.cooldowns).some(([b, until]) => b.startsWith(id(c.group) + ':') && until > now)).length,
        coolingKeys: cooling, disabledKeys: disabled, providerCooldownMs: 0,
        activeRequests: Object.values(state.leases).filter(until => until > now).length,
        queuedRequests: this.queued, limits: this.limits };
    });
  }
  async execute<T>(operation: (key: string, signal: AbortSignal) => Promise<T>, options: PoolExecutionOptions<T> = {}): Promise<T> {
    const deadline = Date.now() + this.limits.maxQueueWaitMs;
    const config = this.modelLimits[options.model || ''] || {};
    const limits = { ...this.limits, ...config };
    const reserved = {
      tokens: options.estimatedTokens ?? ((options.inputTokens || 0) + (options.outputTokens || 0)),
      inputTokens: options.inputTokens || 0, outputTokens: options.outputTokens || 0, audioSeconds: options.audioSeconds || 0,
    };
    for (const value of Object.values(reserved)) if (!Number.isFinite(value) || value < 0) throw new Error('Invalid usage reservation');
    const minute = limits.minuteWindowMs ?? 60000; const day = limits.dayWindowMs ?? 86400000;
    const dimensions: [keyof typeof reserved | 'requests', number, number][] = [
      ['requests', limits.requestsPerMinute, minute], ['requests', limits.requestsPerDay, day],
      ['tokens', limits.tokensPerMinute, minute], ['tokens', limits.tokensPerDay, day],
      ['inputTokens', limits.inputTokensPerMinute || 0, minute], ['outputTokens', limits.outputTokensPerMinute || 0, minute],
      ['audioSeconds', limits.audioSecondsPerHour || 0, 3600000], ['audioSeconds', limits.audioSecondsPerDay || 0, day],
    ];
    if (this.provider === 'groq-audio' && !reserved.audioSeconds) throw new Error('Measured audio duration is required');
    for (const [field, cap] of dimensions) {
      if (cap > 0 && (field === 'requests' ? 1 : reserved[field]) > cap) {
        throw new ProviderRequestTooLargeError(`${this.provider} request exceeds configured ${field} budget; shorten the input/output or configure the actual model quota.`);
      }
    }
    let attempts = 0; let lastWait = 1000;
    this.queued++;
    try {
      while (Date.now() < deadline && attempts < limits.maxAttempts) {
        const reservation = await this.store.transact(this.provider, (state, now) => {
          for (const [lease, until] of Object.entries(state.leases)) if (until <= now) delete state.leases[lease];
          for (const [bucket, events] of Object.entries(state.events)) state.events[bucket] = events.filter(e => e.at > now - Math.max(day, 3600000));
          if (Object.keys(state.leases).length >= limits.concurrency) return { wait: 50 };
          let wait = Infinity; let eligible = false;
          for (let offset = 0; offset < this.credentials.length; offset++) {
            const index = (state.cursor + offset) % this.credentials.length;
            const credential = this.credentials[index];
            if (state.disabled.includes(id(credential.apiKey))) continue;
            eligible = true;
            const group = limits.quotaScope === 'shared' ? 'shared' : credential.group;
            const bucket = `${id(group)}:${config.quotaGroup || options.model || 'default'}`;
            const events = state.events[bucket] || [];
            let blockedFor = Math.max(0, (state.cooldowns[bucket] || 0) - now);
            for (const [field, cap, window] of dimensions) {
              if (!cap) continue;
              const current = events.filter(e => e.at > now - window);
              const cost = field === 'requests' ? 1 : reserved[field];
              let used = current.reduce((sum, e) => sum + (field === 'requests' ? 1 : e[field]), 0);
              for (const e of current) {
                if (used + cost <= cap) break;
                blockedFor = Math.max(blockedFor, e.at + window - now + 1);
                used -= field === 'requests' ? 1 : e[field];
              }
            }
            if (blockedFor > 0) { wait = Math.min(wait, blockedFor); continue; }
            const token = randomUUID();
            state.cursor = (index + 1) % this.credentials.length;
            // Allow bounded HTTP cancellation + cleanup time before crash recovery releases capacity.
            state.leases[token] = now + Math.max(1, deadline - Date.now()) + 10000;
            state.events[bucket] = [...events, { id: token, at: now, ...reserved }];
            return { credential, bucket, token };
          }
          return { wait: eligible ? wait : 300000 };
        });
        if (!reservation.credential) {
          lastWait = reservation.wait || 1000;
          if (Date.now() + lastWait >= deadline) break;
          await sleep(Math.min(lastWait, 250));
          continue;
        }
        attempts++;
        const { credential, bucket, token } = reservation;
        const controller = new AbortController();
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const timeout = new Promise<never>((_, reject) => {
            timer = setTimeout(() => { controller.abort(); reject(new ProviderPoolExhaustedError(this.provider, 'Provider request deadline exceeded.')); }, Math.max(1, deadline - Date.now()));
          });
          const result = await Promise.race([operation(credential.apiKey, controller.signal), timeout]);
          const actual = options.usage?.(result);
          if (actual) await this.store.transact(this.provider, state => {
            const event = state.events[bucket]?.find(e => e.id === token);
            if (event) for (const field of ['tokens', 'inputTokens', 'outputTokens', 'audioSeconds'] as const) {
              const value = actual[field];
              if (typeof value === 'number' && Number.isFinite(value) && value >= 0) event[field] = Math.ceil(value);
            }
          });
          return result;
        } catch (error: any) {
          if (error instanceof ProviderPoolExhaustedError) throw error;
          const status = Number(error?.status ?? error?.statusCode);
          if (status !== 401 && status !== 403 && !providerRetryable(error)) throw error;
          lastWait = Math.max(readRetryAfter(error) || 0, limits.baseCooldownMs * 2 ** Math.min(attempts - 1, 6) + Math.floor(Math.random() * 250));
          await this.store.transact(this.provider, (state, now) => {
            if (status === 401) state.disabled = [...new Set([...state.disabled, id(credential.apiKey)])];
            else state.cooldowns[bucket] = Math.max(state.cooldowns[bucket] || 0, now + lastWait);
          });
          // Never log provider error bodies (they may echo credentials or source content).
          console.warn(`[KeyPool:${this.provider}] ${status || 'transient'}; credential ${id(credential.apiKey).slice(0, 10)} deferred.`);
        } finally {
          if (timer) clearTimeout(timer);
          await this.store.transact(this.provider, state => { delete state.leases[token]; });
        }
      }
      throw new ProviderPoolExhaustedError(this.provider, `${this.provider} quota/queue unavailable; job will retry later.`, lastWait);
    } finally { this.queued--; }
  }
}
const cachedPools = new Map<ProviderPoolName, { signature: string; pool: ProviderKeyPool }>();
const durableStore = new PostgresProviderStateStore();
const testStore = new MemoryProviderStateStore();
export function getProviderPool(provider: ProviderPoolName): ProviderKeyPool {
  if (process.env.PROVIDER_STATE_STORE === 'memory' && process.env.NODE_ENV !== 'test') throw new Error('Memory quota store is only permitted in tests');
  const credentials = loadProviderCredentials(provider);
  const limits = loadProviderLimits(provider);
  const models = JSON.parse(process.env[`${provider === 'google' ? 'GOOGLE' : provider === 'groq-audio' ? 'GROQ_AUDIO' : 'GROQ'}_MODEL_LIMITS`] || '{}');
  for (const config of Object.values(models) as any[]) for (const [name, value] of Object.entries(config)) {
    if (name !== 'quotaGroup' && (typeof value !== 'number' || !Number.isFinite(value) || value < 0)) throw new Error('Invalid per-model quota profile');
  }
  const signature = JSON.stringify({ credentials: credentials.map(c => [id(c.apiKey), c.group]), limits, models });
  if (cachedPools.get(provider)?.signature === signature) return cachedPools.get(provider)!.pool;
  const pool = new ProviderKeyPool(provider, credentials, limits, process.env.PROVIDER_STATE_STORE === 'memory' ? testStore : durableStore, models);
  cachedPools.set(provider, { signature, pool }); return pool;
}
export async function getProviderPoolSnapshots(): Promise<ProviderPoolSnapshot[]> {
  return Promise.all((['google', 'groq', 'groq-audio'] as const).map(async provider => {
    const credentials = loadProviderCredentials(provider);
    if (credentials.length) return getProviderPool(provider).snapshot();
    return { provider, configuredKeys: 0, configuredGroups: 0, availableKeys: 0, coolingKeys: 0, disabledKeys: 0,
      providerCooldownMs: 0, activeRequests: 0, queuedRequests: 0, limits: loadProviderLimits(provider) };
  }));
}
const tokenizer = getEncoding('o200k_base');
export function estimateTokens(value: unknown): number {
  // GPT-OSS text estimate + framing/headroom. Actual provider usage reconciles the ledger.
  // Other tokenizers can differ; reservations are not a claim of exact provider counting.
  return Math.max(1, Math.ceil(tokenizer.encode(typeof value === 'string' ? value : JSON.stringify(value)).length * 1.25) + 64);
}
