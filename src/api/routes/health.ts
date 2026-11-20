import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import { Type } from 'typebox';
import type { Redis } from 'ioredis';
import type { Pool } from '../../db/pool.js';

const CheckResult = Type.Union([Type.Literal('ok'), Type.Literal('error')]);

export const healthRoutes: FastifyPluginAsyncTypebox<{ pool: Pool; redis: Redis }> = async (
  app,
  { pool, redis },
) => {
  app.get(
    '/health',
    {
      schema: {
        tags: ['ops'],
        summary: 'Liveness: the process is up',
        response: { 200: Type.Object({ status: Type.Literal('ok') }) },
      },
    },
    () => ({ status: 'ok' as const }),
  );

  app.get(
    '/ready',
    {
      schema: {
        tags: ['ops'],
        summary: 'Readiness: Postgres and Redis are reachable',
        response: {
          200: Type.Object({
            status: Type.String(),
            checks: Type.Object({ postgres: CheckResult, redis: CheckResult }),
          }),
          503: Type.Object({
            status: Type.String(),
            checks: Type.Object({ postgres: CheckResult, redis: CheckResult }),
          }),
        },
      },
    },
    async (request, reply) => {
      const checks = {
        postgres: await probe(() => pool.query('SELECT 1')),
        redis: await probe(() => redis.ping()),
      };
      const ready = checks.postgres === 'ok' && checks.redis === 'ok';
      if (!ready) request.log.warn({ checks }, 'readiness check failed');
      return reply.status(ready ? 200 : 503).send({ status: ready ? 'ready' : 'unavailable', checks });
    },
  );
};

async function probe(fn: () => Promise<unknown>): Promise<'ok' | 'error'> {
  try {
    await Promise.race([
      fn(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 2_000)),
    ]);
    return 'ok';
  } catch {
    return 'error';
  }
}
