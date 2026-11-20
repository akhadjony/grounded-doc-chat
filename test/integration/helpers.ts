import { inject } from 'vitest';
import type { Redis } from 'ioredis';
import { loadConfig, type Config } from '../../src/config.js';
import type { Pool } from '../../src/db/pool.js';

/** Config for integration tests: real Postgres/Redis, fake LLM and embeddings (deterministic, offline). */
export function testConfig(overrides: Record<string, string> = {}): Config {
  return loadConfig({
    NODE_ENV: 'test',
    LOG_LEVEL: process.env.TEST_LOG_LEVEL ?? 'silent',
    DATABASE_URL: inject('databaseUrl'),
    REDIS_URL: inject('redisUrl'),
    LLM_PROVIDER: 'fake',
    EMBEDDINGS_PROVIDER: 'fake',
    QUERY_REWRITE: 'heuristic',
    INGESTION_BACKOFF_MS: '50',
    SSE_HEARTBEAT_MS: '300',
    ...overrides,
  });
}

/** Empties every table (cascading from the two roots) and the test Redis database. */
export async function resetState(pool: Pool, redis: Redis): Promise<void> {
  await pool.query('TRUNCATE documents, chats RESTART IDENTITY CASCADE');
  await redis.flushdb();
}

/** Polls `fn` until it returns a truthy value or the timeout expires. */
export async function waitFor<T>(
  fn: () => Promise<T | null | undefined | false>,
  { timeoutMs = 15_000, intervalMs = 50, label = 'condition' } = {},
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out after ${timeoutMs} ms waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}
