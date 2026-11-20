import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createContainer, type Container } from '../../src/container.js';
import { createDocument } from '../../src/ingestion/service.js';
import { ingestDocument } from '../../src/ingestion/pipeline.js';
import { findDocument, type DocumentRow } from '../../src/db/documents.repo.js';
import { FakeEmbedder } from '../../src/retrieval/embeddings/fake.js';
import { retrievePassages, type RetrievalStrategy } from '../../src/retrieval/retriever.js';
import { resetState, testConfig } from './helpers.js';

const OWNER = 'retrieval-user';
const embedder = new FakeEmbedder();
const container: Container = createContainer(testConfig(), 'test');
const settings = container.config.retrieval;
const deps = { pool: container.pool, embedder, logger: container.logger };

let paper: DocumentRow;
let tiny: DocumentRow;

async function ingest(content: string): Promise<DocumentRow> {
  const created = await createDocument(container, {
    ownerId: OWNER,
    data: Buffer.from(content),
    filename: 'doc.md',
  });
  await ingestDocument({ ...deps, config: container.config }, { documentId: created.id, run: 1 });
  return (await findDocument(container.pool, OWNER, created.id))!;
}

beforeAll(async () => {
  await resetState(container.pool, container.redis);
  paper = await ingest(readFileSync(new URL('../fixtures/sample-paper.md', import.meta.url), 'utf8'));
  tiny = await ingest('# Note\n\nThe meeting is on Tuesday.');
});
afterAll(() => container.close());

const retrieve = (query: string, strategy: RetrievalStrategy = 'hybrid', doc = paper) =>
  retrievePassages(deps, settings, {
    documentId: doc.id,
    documentEmbeddingModel: doc.embedding_model,
    query,
    strategy,
  });

describe('retrievePassages', () => {
  it.each<RetrievalStrategy>(['hybrid', 'lexical'])(
    'ranks the passage that answers a factual question first (%s)',
    async (strategy) => {
      const { passages, trace } = await retrieve('How many questions does LongQA-Bench contain?', strategy);
      const best = passages.find((p) => p.rank === 1)!;
      expect(best.chunk.content).toContain('12,400 questions');
      expect(trace.strategy).toBe(strategy);
      expect(passages.length).toBe(settings.topK);
    },
  );

  it('retrieves through the vector path alone', async () => {
    // The fake embedder is a hashed bag of words, not a semantic model, so this checks the path
    // (query embedding, model filter, cosine ordering), not ranking quality; that is measured with
    // the real model by `npm run eval`.
    const { passages, trace } = await retrieve('How many questions does LongQA-Bench contain?', 'vector');
    expect(trace.strategy).toBe('vector');
    expect(trace.passages.every((p) => p.vectorRank !== null && p.lexicalRank === null)).toBe(true);
    expect(passages.some((p) => p.chunk.content.includes('12,400 questions'))).toBe(true);
  });

  it('returns passages in document order with fusion details in the trace', async () => {
    const { passages, trace } = await retrieve('learning rate optimizer batch size GPUs');
    const ordinals = passages.map((p) => p.chunk.ordinal);
    expect(ordinals).toEqual([...ordinals].sort((a, b) => a - b));
    expect(new Set(ordinals).size).toBe(ordinals.length);
    expect(trace.passages.find((p) => p.rank === 1)?.lexicalRank).toBeTypeOf('number');
    const top = passages.find((p) => p.rank === 1)!;
    expect(top.chunk.section_path).toEqual(['4 Experimental Setup', '4.3 Implementation Details']);
  });

  it('falls back to the beginning of the document when nothing matches', async () => {
    const { passages, trace } = await retrieve('the of and', 'lexical');
    expect(trace.strategy).toBe('lexical');
    expect(passages.map((p) => p.chunk.ordinal)).toEqual([0, 1, 2]);
  });

  it('uses every chunk of a small document', async () => {
    const { passages, trace } = await retrieve('anything at all', 'hybrid', tiny);
    expect(trace.strategy).toBe('all');
    expect(passages).toHaveLength(1);
  });

  it('degrades to lexical search when the document was embedded with another model', async () => {
    const { trace } = await retrievePassages(deps, settings, {
      documentId: paper.id,
      documentEmbeddingModel: 'some-other-model',
      query: 'training data size',
    });
    expect(trace.strategy).toBe('lexical');
  });
});
