import { describe, expect, it } from 'vitest';
import { OpenAiCompatibleEmbedder } from '../../../src/retrieval/embeddings/openai.js';
import { FakeEmbedder } from '../../../src/retrieval/embeddings/fake.js';
import { chunkEmbeddingInput } from '../../../src/retrieval/embeddings/embedder.js';

function fetchReturning(status: number, body: unknown) {
  const calls: { url: string; body: unknown; headers: Record<string, string> }[] = [];
  const fetchFn = ((url: string, init: RequestInit) => {
    calls.push({
      url,
      body: JSON.parse(init.body as string),
      headers: init.headers as Record<string, string>,
    });
    return Promise.resolve(new Response(JSON.stringify(body), { status }));
  }) as typeof fetch;
  return { fetchFn, calls };
}

describe('OpenAiCompatibleEmbedder', () => {
  it('returns one vector per input, in input order', async () => {
    const { fetchFn, calls } = fetchReturning(200, {
      data: [
        { index: 1, embedding: [0, 1] },
        { index: 0, embedding: [1, 0] },
      ],
    });
    const embedder = new OpenAiCompatibleEmbedder('m', 'http://ollama.test/v1/', 'key', 1_000, fetchFn);
    expect(await embedder.embedDocuments(['a', 'b'])).toEqual([
      [1, 0],
      [0, 1],
    ]);
    expect(calls[0]).toMatchObject({
      url: 'http://ollama.test/v1/embeddings',
      body: { model: 'm', input: ['a', 'b'] },
      headers: { authorization: 'Bearer key' },
    });
  });

  it('fails loudly on HTTP errors and malformed responses (the worker retries them)', async () => {
    await expect(
      new OpenAiCompatibleEmbedder(
        'm',
        'http://x',
        undefined,
        1_000,
        fetchReturning(503, {}).fetchFn,
      ).embedQuery('a'),
    ).rejects.toThrow(/HTTP 503/);
    await expect(
      new OpenAiCompatibleEmbedder(
        'm',
        'http://x',
        undefined,
        1_000,
        fetchReturning(200, { data: [] }).fetchFn,
      ).embedQuery('a'),
    ).rejects.toThrow(/one vector per input/);
  });
});

describe('FakeEmbedder', () => {
  it('is deterministic, normalized, and closer for texts sharing words', async () => {
    const embedder = new FakeEmbedder();
    const [a, b, c] = await embedder.embedDocuments([
      'routing attention windows',
      'attention routing',
      'bananas are yellow',
    ]);
    const dot = (x: number[], y: number[]) => x.reduce((s, v, i) => s + v * y[i]!, 0);
    expect(dot(a!, a!)).toBeCloseTo(1, 6);
    expect(dot(a!, b!)).toBeGreaterThan(dot(a!, c!));
    expect(await embedder.embedQuery('routing attention windows')).toEqual(a);
  });
});

describe('chunkEmbeddingInput', () => {
  it('prepends the document title and section breadcrumb', () => {
    expect(chunkEmbeddingInput('Tidal', ['4 Setup', '4.1 Data'], 'It has 12,400 questions.')).toBe(
      'Tidal\n4 Setup > 4.1 Data\n\nIt has 12,400 questions.',
    );
    expect(chunkEmbeddingInput('', [], 'Text.')).toBe('Text.');
  });
});
