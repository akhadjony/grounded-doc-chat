import pg from 'pg';
import type { TestProject } from 'vitest/node';
import { runMigrations } from '../../src/db/migrator.js';
import { createLogger } from '../../src/logger.js';

declare module 'vitest' {
  export interface ProvidedContext {
    databaseUrl: string;
    redisUrl: string;
  }
}

/**
 * Recreates the test database schema from the migrations once per run. Uses the `docchat_test`
 * database created by docker/postgres/01-test-database.sql and Redis logical database 15, so the
 * suite never touches development data.
 */
export default async function setup(project: TestProject): Promise<void> {
  const databaseUrl = process.env.TEST_DATABASE_URL ?? 'postgres://docchat:docchat@localhost:5432/docchat_test';
  const redisUrl = process.env.TEST_REDIS_URL ?? 'redis://localhost:6379/15';

  const pool = new pg.Pool({ connectionString: databaseUrl, max: 1 });
  try {
    await pool.query('DROP SCHEMA IF EXISTS public CASCADE');
    await pool.query('CREATE SCHEMA public');
    await runMigrations(pool, createLogger({ logLevel: 'warn' }));
  } catch (error) {
    throw new Error(
      `Integration tests need Postgres at ${databaseUrl}. Start it with: docker compose up -d postgres redis`,
      { cause: error },
    );
  } finally {
    await pool.end();
  }

  project.provide('databaseUrl', databaseUrl);
  project.provide('redisUrl', redisUrl);
}
