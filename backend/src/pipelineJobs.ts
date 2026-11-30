import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { pipelineDb } from './pipelineDb.js';
import { ProviderPoolExhaustedError, providerRetryable } from './providerKeyPool.js';

const context = new AsyncLocalStorage<string>();
export async function cachedPipelineCall<T>(operation: string, input: unknown, execute: () => Promise<T>): Promise<T> {
  const questionId = context.getStore();
  if (!questionId) return execute();
  const id = createHash('sha256').update(JSON.stringify([questionId, operation, input])).digest('hex');
  const cached = await pipelineDb.query('SELECT result FROM "PipelineCall" WHERE id=$1', [id]);
  if (cached.rows.length) return cached.rows[0].result;
  const result = await execute();
  await pipelineDb.query(`INSERT INTO "PipelineCall" (id, "questionId", result) VALUES ($1,$2,$3::jsonb) ON CONFLICT DO NOTHING`,
    [id, questionId, JSON.stringify(result)]);
  return result;
}

export async function recoverPipelineJobs(): Promise<void> {
  // Also recovers an ingestion request that crashed between saving the question and enqueueing it.
  await pipelineDb.query(`INSERT INTO "PipelineJob" ("questionId", state, attempts, "availableAt")
    SELECT id, 'queued', 0, now() FROM "StagedQuestion"
    WHERE status LIKE 'PENDING_%' OR status='WAITING_PROVIDER'
    ON CONFLICT DO NOTHING`);
}
export async function enqueueQuestion(questionId: string): Promise<void> {
  await pipelineDb.query(`INSERT INTO "PipelineJob" ("questionId", state, attempts, "availableAt")
    VALUES ($1, 'queued', 0, now()) ON CONFLICT DO NOTHING`, [questionId]);
}

/** Session advisory locks prevent concurrent processing even if a job's lease expires. */
export async function runNextPipelineJob(process: (id: string) => Promise<void>): Promise<boolean> {
  const client = await pipelineDb.connect();
  let questionId: string | undefined;
  try {
    await client.query('BEGIN');
    const candidates = await client.query(`SELECT "questionId" FROM "PipelineJob"
      WHERE (state='queued' AND "availableAt"<=now()) OR (state='running' AND "leaseUntil"<now())
      ORDER BY "availableAt" FOR UPDATE SKIP LOCKED LIMIT 10`);
    for (const candidate of candidates.rows) {
      const lock = await client.query('SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS locked', [candidate.questionId]);
      if (lock.rows[0].locked) { questionId = candidate.questionId; break; }
    }
    if (!questionId) { await client.query('COMMIT'); return false; }
    await client.query(`UPDATE "PipelineJob" SET state='running', attempts=attempts+1,
      "leaseUntil"=now()+interval '5 minutes' WHERE "questionId"=$1`, [questionId]);
    await client.query('COMMIT');
    try {
      await context.run(questionId, () => process(questionId!));
      await client.query(`UPDATE "PipelineJob" SET state='done', "leaseUntil"=NULL, "lastError"=NULL WHERE "questionId"=$1`, [questionId]);
    } catch (error) {
      const retryable = error instanceof ProviderPoolExhaustedError || providerRetryable(error);
      const delay = error instanceof ProviderPoolExhaustedError ? error.retryAfterMs : 60000;
      // Atomic status + retry time, safe to survive a restart. Never store provider error bodies or keys.
      await client.query('BEGIN');
      await client.query(`UPDATE "PipelineJob" SET state=$2, "leaseUntil"=NULL,
        "availableAt"=now()+($3 * interval '1 millisecond'), "lastError"=$4 WHERE "questionId"=$1`,
        [questionId, retryable ? 'queued' : 'failed', Math.max(1000, Math.min(delay || 60000, 86400000)),
          retryable ? 'Provider unavailable; retry scheduled' : 'Processing failed; inspect backend configuration']);
      await client.query(`UPDATE "StagedQuestion" SET status=$2, "updatedAt"=now() WHERE id=$1`,
        [questionId, retryable ? 'WAITING_PROVIDER' : 'FAILED_AI']);
      await client.query('COMMIT');
    }
    return true;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    if (questionId) await client.query('SELECT pg_advisory_unlock(hashtextextended($1,0))', [questionId]).catch(() => {});
    client.release();
  }
}

export function startPipelineWorker(process: (id: string) => Promise<void>): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tick = async () => {
    try { await recoverPipelineJobs(); await runNextPipelineJob(process); }
    catch { console.error('[Worker] Database/processing unavailable; polling will retry.'); }
    if (!stopped) timer = setTimeout(tick, 1000);
  };
  void tick();
  return () => { stopped = true; if (timer) clearTimeout(timer); };
}
