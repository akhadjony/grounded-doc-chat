import type { Redis } from 'ioredis';
import type { Config } from './config.js';
import { createLogger, type Logger } from './logger.js';
import { createPool, type Pool } from './db/pool.js';
import { createRedis } from './queue/redis.js';

/**
 * Composition root. Everything with a lifecycle is created here and closed in reverse order,
 * so entrypoints (server, worker, tests) stay a few lines long.
 */
export interface Container {
  config: Config;
  logger: Logger;
  pool: Pool;
  redis: Redis;
  close(): Promise<void>;
}

export function createContainer(config: Config, role: 'api' | 'worker' | 'test'): Container {
  const logger = createLogger(config, { process: role });
  const pool = createPool(config.databaseUrl, role === 'worker' ? 20 : 10);
  pool.on('error', (err) => logger.error({ err }, 'idle postgres client error'));
  const redis = createRedis(config.redisUrl, 'client', `${role}-client`);
  redis.on('error', (err) => logger.warn({ err: err.message }, 'redis client error'));

  return {
    config,
    logger,
    pool,
    redis,
    async close() {
      await Promise.allSettled([redis.quit(), pool.end()]);
    },
  };
}
