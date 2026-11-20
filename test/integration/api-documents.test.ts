import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../../src/api/app.js';
import { createContainer, type Container } from '../../src/container.js';
import { startWorkers, type RunningWorkers } from '../../src/workers.js';
import { withTransaction } from '../../src/db/pool.js';
import {
  claimDocumentForProcessing,
  insertDocument,
  markDocumentFailed,
} from '../../src/db/documents.repo.js';
import { resetState, testConfig, waitFor } from './helpers.js';

const fixture = (name: string) => readFileSync(new URL(`../fixtures/${name}`, import.meta.url));

/** Minimal multipart/form-data encoder for inject(). */
export function multipart(
  fields: Record<string, string>,
  file?: { name: string; type: string; data: Buffer },
) {
  const boundary = '----docchat-test-boundary';
  const parts: Buffer[] = [];
  for (const [name, value] of Object.entries(fields)) {
    parts.push(
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`),
    );
  }
  if (file) {
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${file.name}"\r\nContent-Type: ${file.type}\r\n\r\n`,
      ),
      file.data,
      Buffer.from('\r\n'),
    );
  }
  parts.push(Buffer.from(`--${boundary}--\r\n`));
  return {
    payload: Buffer.concat(parts),
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
  };
}

describe('documents API', () => {
  let container: Container;
  let app: App;
  let workers: RunningWorkers;

  beforeAll(async () => {
    container = createContainer(testConfig({ MAX_UPLOAD_BYTES: '200000' }), 'test');
    app = await buildApp(container);
    workers = startWorkers(container);
  });
  afterAll(async () => {
    await workers.close();
    await app.close();
    await container.close();
  });
  beforeEach(() => resetState(container.pool, container.redis));

  const waitUntilSettled = (id: string) =>
    waitFor(
      async () => {
        const res = await app.inject({ method: 'GET', url: `/v1/documents/${id}` });
        const body = res.json<{ status: string }>();
        return body.status === 'ready' || body.status === 'failed' ? body : null;
      },
      { label: `document ${id}` },
    );

  it('accepts JSON text, reports progress and serves the canonical text and chunks', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/documents',
      payload: { content: fixture('sample-paper.md').toString('utf8') },
    });
    expect(res.statusCode).toBe(202);
    const doc = res.json<{ id: string; status: string; title: string; mediaType: string }>();
    expect(res.headers.location).toBe(`/v1/documents/${doc.id}`);
    expect(doc).toMatchObject({ status: 'queued', mediaType: 'text/markdown' });
    expect(doc.title).toMatch(/^Tidal/);

    const ready = await waitUntilSettled(doc.id);
    expect(ready).toMatchObject({ status: 'ready', error: null, stats: { pages: null } });

    const content = await app.inject({ method: 'GET', url: `/v1/documents/${doc.id}/content` });
    expect(content.statusCode).toBe(200);
    const text = content.json<{ text: string }>().text;
    expect(text).toContain('LongQA-Bench contains 12,400 questions');

    const chunks = await app.inject({ method: 'GET', url: `/v1/documents/${doc.id}/chunks?limit=3` });
    const items = chunks.json<{ items: { start: number; end: number; text: string; section: string[] }[] }>()
      .items;
    expect(items).toHaveLength(3);
    for (const chunk of items) expect(text.slice(chunk.start, chunk.end)).toBe(chunk.text);
  });

  it('accepts multipart uploads of Markdown and PDF files', async () => {
    const md = multipart(
      { title: 'My notes' },
      { name: 'notes.md', type: 'text/markdown', data: Buffer.from('# Notes\n\nHello.') },
    );
    const mdRes = await app.inject({ method: 'POST', url: '/v1/documents', ...md });
    expect(mdRes.statusCode).toBe(202);
    expect(mdRes.json()).toMatchObject({
      title: 'My notes',
      filename: 'notes.md',
      mediaType: 'text/markdown',
    });

    const pdf = multipart(
      {},
      { name: 'paper.pdf', type: 'application/pdf', data: fixture('sample-paper.pdf') },
    );
    const pdfRes = await app.inject({ method: 'POST', url: '/v1/documents', ...pdf });
    expect(pdfRes.statusCode).toBe(202);
    const ready = await waitUntilSettled(pdfRes.json<{ id: string }>().id);
    expect(ready).toMatchObject({ status: 'ready', mediaType: 'application/pdf', stats: { pages: 3 } });
  });

  it.each([
    [{ payload: {} }, 400, 'VALIDATION_ERROR'],
    [{ payload: { content: '  \n ' } }, 400, 'EMPTY_DOCUMENT'],
    [{ payload: { content: 'x', extra: true } }, 400, 'VALIDATION_ERROR'],
    [
      {
        ...multipart(
          {},
          { name: 'a.docx', type: 'application/vnd.openxmlformats', data: Buffer.from('PK..') },
        ),
      },
      415,
      'UNSUPPORTED_MEDIA_TYPE',
    ],
    [{ ...multipart({ title: 'no file' }) }, 400, 'VALIDATION_ERROR'],
    [
      { ...multipart({}, { name: 'big.txt', type: 'text/plain', data: Buffer.alloc(250_000, 'a') }) },
      413,
      'PAYLOAD_TOO_LARGE',
    ],
    [
      { payload: 'plain text body', headers: { 'content-type': 'text/plain' } },
      415,
      'UNSUPPORTED_MEDIA_TYPE',
    ],
  ])('rejects bad uploads up front (%#)', async (request, status, code) => {
    const res = await app.inject({ method: 'POST', url: '/v1/documents', ...request });
    expect(res.statusCode).toBe(status);
    expect(res.json()).toMatchObject({ error: { code } });
  });

  it('distinguishes not-ready, failed, missing and malformed document ids', async () => {
    const queued = await withTransaction(container.pool, (tx) =>
      insertDocument(
        tx,
        {
          ownerId: 'local-user',
          title: 'Q',
          filename: null,
          mediaType: 'text/plain',
          sizeBytes: 1,
          sha256: 'x',
        },
        Buffer.from('x'),
      ),
    );
    const notReady = await app.inject({ method: 'GET', url: `/v1/documents/${queued.id}/content` });
    expect(notReady.statusCode).toBe(409);
    expect(notReady.json()).toMatchObject({
      error: { code: 'DOCUMENT_NOT_READY', details: { status: 'queued' } },
    });
    const status = await app.inject({ method: 'GET', url: `/v1/documents/${queued.id}` });
    expect(status.headers['retry-after']).toBe('1');

    await claimDocumentForProcessing(container.pool, queued.id, 1);
    await markDocumentFailed(container.pool, queued.id, 1, {
      code: 'EMPTY_DOCUMENT',
      message: 'empty',
      retryable: false,
    });
    const failed = await app.inject({ method: 'GET', url: `/v1/documents/${queued.id}/content` });
    expect(failed.json()).toMatchObject({ error: { code: 'DOCUMENT_FAILED' } });
    const doc = await app.inject({ method: 'GET', url: `/v1/documents/${queued.id}` });
    expect(doc.json()).toMatchObject({
      status: 'failed',
      error: { code: 'EMPTY_DOCUMENT', retryable: false },
    });

    const missing = await app.inject({
      method: 'GET',
      url: '/v1/documents/00000000-0000-4000-8000-000000000000',
    });
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toMatchObject({ error: { code: 'DOCUMENT_NOT_FOUND' } });

    const malformed = await app.inject({ method: 'GET', url: '/v1/documents/not-a-uuid' });
    expect(malformed.statusCode).toBe(400);
    expect(malformed.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
  });

  it('retries failed documents only and deletes documents', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/v1/documents',
      payload: { content: '# A\n\nText.' },
    });
    const id = created.json<{ id: string }>().id;
    await waitUntilSettled(id);

    const retry = await app.inject({ method: 'POST', url: `/v1/documents/${id}/retry` });
    expect(retry.statusCode).toBe(409);
    expect(retry.json()).toMatchObject({ error: { code: 'DOCUMENT_NOT_FAILED' } });

    expect((await app.inject({ method: 'DELETE', url: `/v1/documents/${id}` })).statusCode).toBe(204);
    expect((await app.inject({ method: 'GET', url: `/v1/documents/${id}` })).statusCode).toBe(404);
    expect((await app.inject({ method: 'DELETE', url: `/v1/documents/${id}` })).statusCode).toBe(404);
  });

  it('lists documents with cursor pagination', async () => {
    for (const n of [1, 2, 3]) {
      await app.inject({
        method: 'POST',
        url: '/v1/documents',
        payload: { content: `Doc ${n}`, title: `Doc ${n}` },
      });
    }
    const first = await app.inject({ method: 'GET', url: '/v1/documents?limit=2' });
    const page1 = first.json<{ items: { title: string }[]; nextCursor: string }>();
    expect(page1.items.map((d) => d.title)).toEqual(['Doc 3', 'Doc 2']);
    const second = await app.inject({
      method: 'GET',
      url: `/v1/documents?limit=2&cursor=${page1.nextCursor}`,
    });
    expect(second.json()).toMatchObject({ items: [{ title: 'Doc 1' }], nextCursor: null });
  });
});

describe('owner isolation (AUTH_MODE=header)', () => {
  let container: Container;
  let app: App;

  beforeAll(async () => {
    container = createContainer(testConfig({ AUTH_MODE: 'header' }), 'test');
    app = await buildApp(container);
  });
  afterAll(async () => {
    await app.close();
    await container.close();
  });
  beforeEach(() => resetState(container.pool, container.redis));

  it("hides other users' documents and requires an identity on /v1", async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/v1/documents',
      headers: { 'x-user-id': 'alice' },
      payload: { content: 'Private notes' },
    });
    const id = created.json<{ id: string }>().id;

    const asBob = await app.inject({
      method: 'GET',
      url: `/v1/documents/${id}`,
      headers: { 'x-user-id': 'bob' },
    });
    expect(asBob.statusCode).toBe(404);
    const bobList = await app.inject({
      method: 'GET',
      url: '/v1/documents',
      headers: { 'x-user-id': 'bob' },
    });
    expect(bobList.json()).toMatchObject({ items: [] });
    const asAlice = await app.inject({
      method: 'GET',
      url: `/v1/documents/${id}`,
      headers: { 'x-user-id': 'alice' },
    });
    expect(asAlice.statusCode).toBe(200);

    const anonymous = await app.inject({ method: 'GET', url: '/v1/documents' });
    expect(anonymous.statusCode).toBe(401);
    expect(anonymous.json()).toMatchObject({ error: { code: 'UNAUTHENTICATED' } });
    expect((await app.inject({ method: 'GET', url: '/health' })).statusCode).toBe(200);
  });
});
