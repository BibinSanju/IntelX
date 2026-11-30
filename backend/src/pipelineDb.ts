import { Pool } from 'pg';

// Shared durable coordination; never fall back to process-local counters in production.
export const pipelineDb = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: 10,
  connectionTimeoutMillis: 5000,
  statement_timeout: 5000,
  idleTimeoutMillis: 10000,
});
