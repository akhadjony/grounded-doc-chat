import type { Redis } from 'ioredis';
import type { Config } from './config.js';
import { createLogger, type Logger } from './logger.js';
import { createPool, type Pool } from './db/pool.js';
import { createRedis } from './queue/redis.js';
import { createQueues, type Queues } from './queue/queues.js';

/**
 * Composition root. Everything with a lifecycle is created here and closed in reverse order,
 * so entrypoints (server, worker, tests) stay a few lines long.
 */
export interface Container {
  config: Config;
  logger: Logger;
  pool: Pool;
  /** Shared non-blocking Redis client: queue producers, event publishing, health checks. */
  redis: Redis;
  queues: Queues;
  close(): Promise<void>;
}

export function createContainer(config: Config, role: 'api' | 'worker' | 'test'): Container {
  const logger = createLogger(config, { process: role });
  const pool = createPool(config.databaseUrl, role === 'worker' ? 20 : 10);
  pool.on('error', (err) => logger.error({ err }, 'idle postgres client error'));
  const redis = createRedis(config.redisUrl, 'client', `${role}-client`);
  redis.on('error', (err) => logger.warn({ err: err.message }, 'redis client error'));
  const queues = createQueues(redis, config);

  return {
    config,
    logger,
    pool,
    redis,
    queues,
    async close() {
      await queues.close();
      await Promise.allSettled([redis.quit(), pool.end()]);
    },
  };
}
