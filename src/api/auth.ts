import type { FastifyInstance } from 'fastify';
import type { Config } from '../config.js';
import { AppError } from '../errors.js';

export interface RequestUser {
  id: string;
}

declare module 'fastify' {
  interface FastifyRequest {
    user: RequestUser;
  }
}

const USER_ID = /^[\w.@-]{1,128}$/;

/**
 * The authentication seam (docs/DESIGN.md §11). Every /v1 route reads `request.user.id` and every
 * repository call is scoped by it. Today:
 * - `single-user`: everyone is DEFAULT_USER_ID;
 * - `header`: X-User-Id, only to exercise isolation in tests. It is not authentication.
 * In production this hook would verify a session cookie or JWT and set the same field.
 */
export function registerAuth(app: FastifyInstance, config: Config): void {
  app.decorateRequest('user', null as unknown as RequestUser);
  app.addHook('onRequest', async (request) => {
    if (!request.url.startsWith('/v1/')) return;
    if (config.auth.mode === 'single-user') {
      request.user = { id: config.auth.defaultUserId };
      return;
    }
    const header = request.headers['x-user-id'];
    if (typeof header !== 'string' || !USER_ID.test(header)) {
      throw new AppError('UNAUTHENTICATED', 'Missing or invalid X-User-Id header.', { statusCode: 401 });
    }
    request.user = { id: header };
  });
}
