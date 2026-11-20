import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import { Type, type Static } from 'typebox';
import { AppError, Errors } from '../../errors.js';
import { deleteDocument, findDocument, getDocumentContent, listDocuments } from '../../db/documents.repo.js';
import { listChunks } from '../../db/chunks.repo.js';
import { createDocument, retryDocument, type DocumentServiceDeps } from '../../ingestion/service.js';
import { toChunkDto, toDocumentDto } from '../../dto.js';
import {
  ChunkList,
  CreateDocumentJson,
  DocumentContentDto,
  DocumentDto,
  DocumentList,
  DocumentParams,
  ErrorBody,
  ErrorResponses,
  OffsetPagination,
  Pagination,
} from '../schemas.js';

export const documentRoutes: FastifyPluginAsyncTypebox<DocumentServiceDeps> = async (app, deps) => {
  const { pool, config } = deps;

  app.post(
    '/v1/documents',
    {
      // JSON bodies carry the text escaped, so allow headroom over the raw upload limit.
      bodyLimit: config.limits.maxUploadBytes * 2 + 64 * 1024,
      schema: {
        tags: ['documents'],
        summary: 'Add a document',
        description:
          'Either `multipart/form-data` with a `file` field (.md, .txt or .pdf) and an optional `title` field, ' +
          'or JSON with the text in `content`. Returns 202: the document is prepared in the background. ' +
          'Poll `GET /v1/documents/{id}` until `status` is `ready` (or `failed`, with `error`).',
        body: { content: { 'application/json': { schema: CreateDocumentJson } } },
        response: { 202: DocumentDto, 413: ErrorBody, 415: ErrorBody, ...ErrorResponses },
      },
    },
    async (request, reply) => {
      const ownerId = request.user.id;
      let doc;
      if (request.isMultipart()) {
        let file: { data: Buffer; filename: string; mimetype: string } | null = null;
        let title: string | undefined;
        for await (const part of request.parts()) {
          if (part.type === 'file') {
            const data = await part.toBuffer(); // always drain the stream
            if (part.fieldname !== 'file' || file)
              throw Errors.validation('Send exactly one file, in the "file" field.');
            file = { data, filename: part.filename, mimetype: part.mimetype };
          } else if (part.fieldname === 'title' && typeof part.value === 'string') {
            title = part.value;
          }
        }
        if (!file) throw Errors.validation('Missing the "file" field.');
        doc = await createDocument(deps, {
          ownerId,
          data: file.data,
          title,
          filename: file.filename,
          declaredType: file.mimetype,
        });
      } else {
        // Only JSON reaches this branch with a validated body; anything else Fastify can parse
        // (e.g. text/plain) is not an accepted upload format.
        if (!request.headers['content-type']?.toLowerCase().startsWith('application/json')) {
          throw new AppError(
            'UNSUPPORTED_MEDIA_TYPE',
            'Send application/json with a "content" field, or multipart/form-data with a "file" field.',
            { statusCode: 415 },
          );
        }
        const body = request.body as Static<typeof CreateDocumentJson>;
        if (body.content.trim() === '') {
          throw new AppError('EMPTY_DOCUMENT', 'The document is empty.', { statusCode: 400 });
        }
        doc = await createDocument(deps, {
          ownerId,
          data: Buffer.from(body.content, 'utf8'),
          title: body.title,
          filename: body.filename ?? null,
          declaredType: body.mediaType ?? 'text/markdown',
        });
      }
      return reply.code(202).header('location', `/v1/documents/${doc.id}`).send(toDocumentDto(doc));
    },
  );

  app.get(
    '/v1/documents',
    {
      schema: {
        tags: ['documents'],
        summary: 'List documents, newest first',
        querystring: Pagination,
        response: { 200: DocumentList, ...ErrorResponses },
      },
    },
    async (request) => {
      const page = await listDocuments(pool, request.user.id, request.query);
      return { items: page.items.map(toDocumentDto), nextCursor: page.nextCursor };
    },
  );

  app.get(
    '/v1/documents/:documentId',
    {
      schema: {
        tags: ['documents'],
        summary: 'Get a document and its processing status',
        description: 'While `status` is `queued` or `processing`, the response carries `Retry-After: 1`.',
        params: DocumentParams,
        response: { 200: DocumentDto, ...ErrorResponses },
      },
    },
    async (request, reply) => {
      const doc = await findDocument(pool, request.user.id, request.params.documentId);
      if (!doc) throw Errors.notFound('document');
      if (doc.status === 'queued' || doc.status === 'processing') reply.header('retry-after', '1');
      return toDocumentDto(doc);
    },
  );

  app.get(
    '/v1/documents/:documentId/content',
    {
      schema: {
        tags: ['documents'],
        summary: 'Canonical text of a ready document',
        description: 'Use it to show the document and highlight citations by their `start`/`end` offsets.',
        params: DocumentParams,
        response: { 200: DocumentContentDto, ...ErrorResponses },
      },
    },
    async (request) => {
      const { documentId } = request.params;
      const doc = await findDocument(pool, request.user.id, documentId);
      if (!doc) throw Errors.notFound('document');
      const content =
        doc.status === 'ready' ? await getDocumentContent(pool, request.user.id, documentId) : null;
      if (!content) throw notReady(doc.status);
      return { documentId, text: content.content, pages: content.pages };
    },
  );

  app.get(
    '/v1/documents/:documentId/chunks',
    {
      schema: {
        tags: ['documents'],
        summary: 'How the document was split for search (inspection and debugging)',
        params: DocumentParams,
        querystring: OffsetPagination,
        response: { 200: ChunkList, ...ErrorResponses },
      },
    },
    async (request) => {
      const doc = await findDocument(pool, request.user.id, request.params.documentId);
      if (!doc) throw Errors.notFound('document');
      const rows = await listChunks(pool, doc.id, request.query);
      return { items: rows.map(toChunkDto) };
    },
  );

  app.post(
    '/v1/documents/:documentId/retry',
    {
      schema: {
        tags: ['documents'],
        summary: 'Process a failed document again',
        params: DocumentParams,
        response: { 202: DocumentDto, ...ErrorResponses },
      },
    },
    async (request, reply) => {
      const doc = await retryDocument(deps, request.user.id, request.params.documentId);
      return reply.code(202).send(toDocumentDto(doc));
    },
  );

  app.delete(
    '/v1/documents/:documentId',
    {
      schema: {
        tags: ['documents'],
        summary: 'Delete a document with its chunks, chats and messages',
        params: DocumentParams,
        response: { 204: Type.Null(), ...ErrorResponses },
      },
    },
    async (request, reply) => {
      const deleted = await deleteDocument(pool, request.user.id, request.params.documentId);
      if (!deleted) throw Errors.notFound('document');
      return reply.code(204).send(null);
    },
  );
};

export function notReady(status: string): AppError {
  return status === 'failed'
    ? Errors.conflict('DOCUMENT_FAILED', 'The document could not be processed. See its error and retry it.', {
        status,
      })
    : Errors.conflict('DOCUMENT_NOT_READY', 'The document is still being processed. Try again shortly.', {
        status,
      });
}
