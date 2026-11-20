import { Redis } from 'ioredis';

/**
 * - `client`: normal commands (queue producers, event publishing, health checks).
 * - `blocking`: BullMQ workers and SSE readers that issue blocking commands (BRPOPLPUSH, XREAD BLOCK).
 *   They must never give up on a command while Redis reconnects, so `maxRetriesPerRequest` is null.
 *
 * We always hand BullMQ explicit ioredis instances: BullMQ 6 loads ioredis lazily with `require`,
 * which is not available in every ESM context, and explicit instances make connection ownership
 * (who closes what) obvious.
 */
export type RedisPurpose = 'client' | 'blocking';

export function createRedis(url: string, purpose: RedisPurpose, name: string): Redis {
  return new Redis(url, {
    connectionName: `docchat:${name}`,
    maxRetriesPerRequest: purpose === 'blocking' ? null : 3,
    enableReadyCheck: true,
  });
}
