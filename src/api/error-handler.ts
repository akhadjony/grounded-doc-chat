import type { FastifyError, FastifyInstance } from 'fastify';
import { AppError } from '../errors.js';

/**
 * One error envelope for every failure: { error: { code, message, details? } }.
 * Codes are part of the API contract (docs/INTEGRATION.md#errors).
 */
export function registerErrorHandling(app: FastifyInstance): void {
  app.setErrorHandler((error: FastifyError | AppError | Error, request, reply) => {
    if (error instanceof AppError) {
      if (error.statusCode >= 500) request.log.error({ err: error }, 'request failed');
      return reply.status(error.statusCode).send({
        error: {
          code: error.code,
          message: error.message,
          ...(error.details ? { details: error.details } : {}),
        },
      });
    }

    const fastifyError = error as FastifyError;
    if (fastifyError.validation) {
      return reply.status(400).send({
        error: {
          code: 'VALIDATION_ERROR',
          message: fastifyError.message,
          details: fastifyError.validation.map((v) => ({
            path: v.instancePath || v.params?.['missingProperty'] || '',
            message: v.message,
          })),
        },
      });
    }

    const mapped = FASTIFY_CODES[fastifyError.code ?? ''];
    if (mapped) {
      return reply
        .status(mapped.status)
        .send({ error: { code: mapped.code, message: fastifyError.message } });
    }

    if (fastifyError.statusCode && fastifyError.statusCode < 500) {
      return reply
        .status(fastifyError.statusCode)
        .send({ error: { code: fastifyError.code ?? 'BAD_REQUEST', message: fastifyError.message } });
    }

    request.log.error({ err: error }, 'unhandled error');
    return reply.status(500).send({ error: { code: 'INTERNAL', message: 'Internal server error' } });
  });

  app.setNotFoundHandler((request, reply) =>
    reply
      .status(404)
      .send({
        error: { code: 'ROUTE_NOT_FOUND', message: `Route ${request.method} ${request.url} not found` },
      }),
  );
}

const FASTIFY_CODES: Record<string, { status: number; code: string }> = {
  FST_REQ_FILE_TOO_LARGE: { status: 413, code: 'PAYLOAD_TOO_LARGE' },
  FST_ERR_CTP_BODY_TOO_LARGE: { status: 413, code: 'PAYLOAD_TOO_LARGE' },
  FST_ERR_CTP_INVALID_MEDIA_TYPE: { status: 415, code: 'UNSUPPORTED_MEDIA_TYPE' },
  FST_ERR_CTP_EMPTY_JSON_BODY: { status: 400, code: 'VALIDATION_ERROR' },
  FST_ERR_CTP_INVALID_JSON_BODY: { status: 400, code: 'VALIDATION_ERROR' },
  FST_INVALID_MULTIPART_CONTENT_TYPE: { status: 415, code: 'UNSUPPORTED_MEDIA_TYPE' },
  FST_FILES_LIMIT: { status: 400, code: 'VALIDATION_ERROR' },
  FST_PARTS_LIMIT: { status: 400, code: 'VALIDATION_ERROR' },
};
