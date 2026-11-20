import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import Fastify, {
  LogController,
  type FastifyBaseLogger,
  type FastifyInstance,
  type RawServerDefault,
} from 'fastify';
import cors from '@fastify/cors';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import multipart from '@fastify/multipart';
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import type { Redis } from 'ioredis';
import type { Config } from '../config.js';
import type { Logger } from '../logger.js';
import type { Pool } from '../db/pool.js';
import type { Queues } from '../queue/queues.js';
import { registerAuth } from './auth.js';
import { registerErrorHandling } from './error-handler.js';
import { healthRoutes } from './routes/health.js';
import { documentRoutes } from './routes/documents.js';
import { chatRoutes } from './routes/chats.js';
import { messageRoutes } from './routes/messages.js';

export type App = FastifyInstance<
  RawServerDefault,
  IncomingMessage,
  ServerResponse<IncomingMessage>,
  FastifyBaseLogger,
  TypeBoxTypeProvider
>;

export interface AppDeps {
  config: Config;
  logger: Logger;
  pool: Pool;
  redis: Redis;
  queues: Queues;
}

export async function buildApp(deps: AppDeps): Promise<App> {
  const app = Fastify<RawServerDefault, IncomingMessage, ServerResponse<IncomingMessage>, FastifyBaseLogger>({
    loggerInstance: deps.logger,
    genReqId: (req) => {
      const header = req.headers['x-request-id'];
      return typeof header === 'string' && header.length > 0 && header.length <= 128 ? header : randomUUID();
    },
    logController: new LogController({ requestIdLogLabel: 'requestId' }),
    ajv: { customOptions: { coerceTypes: 'array', useDefaults: true, removeAdditional: false } },
  }).withTypeProvider<TypeBoxTypeProvider>();

  app.addHook('onRequest', async (request, reply) => {
    reply.header('x-request-id', request.id);
  });
  registerErrorHandling(app);
  registerAuth(app, deps.config);

  await app.register(cors, {
    origin:
      deps.config.http.corsOrigin === '*'
        ? true
        : deps.config.http.corsOrigin.split(',').map((o) => o.trim()),
    exposedHeaders: ['location', 'retry-after', 'x-request-id'],
  });

  await app.register(swagger, {
    openapi: {
      openapi: '3.1.0',
      info: {
        title: 'Grounded Doc Chat: chat with a document',
        version: '1.0.0',
        description:
          'Upload a document, wait until it is ready, then ask questions. Answers stream over SSE and every quote is verified against the stored document text. See docs/INTEGRATION.md.',
      },
      tags: [
        { name: 'documents', description: 'Upload documents and follow their preparation' },
        { name: 'chats', description: 'Conversations about one document' },
        { name: 'messages', description: 'Questions, answers and answer streams' },
        { name: 'ops', description: 'Health checks' },
      ],
    },
  });
  await app.register(swaggerUi, { routePrefix: '/docs' });

  await app.register(multipart, {
    limits: { fileSize: deps.config.limits.maxUploadBytes, files: 1, fields: 5, parts: 6 },
  });

  await app.register(healthRoutes, { pool: deps.pool, redis: deps.redis });
  await app.register(documentRoutes, deps);
  await app.register(chatRoutes, deps);
  await app.register(messageRoutes, deps);

  return app;
}
