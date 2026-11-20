import type { Logger } from '../logger.js';
import type { Pool } from '../db/pool.js';
import {
  countChunks,
  getChunksByIds,
  listChunks,
  searchLexical,
  searchVector,
  type ChunkRow,
  type ScoredChunkId,
} from '../db/chunks.repo.js';
import type { RetrievalTrace } from '../db/messages.repo.js';
import type { Embedder } from './embeddings/embedder.js';
import { reciprocalRankFusion } from './rrf.js';

export type RetrievalStrategy = 'hybrid' | 'lexical' | 'vector';

export interface RetrievalSettings {
  topK: number;
  candidates: number;
  rrfK: number;
}

export interface RetrieverDeps {
  pool: Pool;
  embedder: Embedder | null;
  logger: Logger;
}

export interface RetrievalInput {
  documentId: string;
  /** Model that embedded the document's chunks; vectors are only compared within one model. */
  documentEmbeddingModel: string | null;
  query: string;
  strategy?: RetrievalStrategy;
}

export interface RetrievedPassage {
  chunk: ChunkRow;
  /** 1-based rank after fusion (1 = most relevant). */
  rank: number;
  score: number;
  lexicalRank: number | null;
  vectorRank: number | null;
}

export interface RetrievalResult {
  /** In document order, which is how they are shown to the model. */
  passages: RetrievedPassage[];
  trace: RetrievalTrace;
}

/**
 * Hybrid retrieval within one document: full-text and vector candidates fused with RRF.
 * Degrades instead of failing: no embedder, a document embedded with another model, or a failing
 * embedding call all fall back to lexical search, and a query that matches nothing falls back to the
 * beginning of the document so the model can still say what the document is about.
 */
export async function retrievePassages(
  deps: RetrieverDeps,
  settings: RetrievalSettings,
  input: RetrievalInput,
): Promise<RetrievalResult> {
  const { pool, embedder, logger } = deps;
  const strategy = input.strategy ?? 'hybrid';

  const total = await countChunks(pool, input.documentId);
  if (total <= settings.topK) {
    // Small document: every chunk fits in the prompt, so there is nothing to rank.
    const chunks = await listChunks(pool, input.documentId, { limit: settings.topK, offset: 0 });
    return result(
      'all',
      chunks.map((chunk, i) => ({ chunk, rank: i + 1, score: 1, lexicalRank: null, vectorRank: null })),
    );
  }

  const vectorUsable =
    strategy !== 'lexical' && embedder !== null && embedder.model === input.documentEmbeddingModel;
  if (strategy !== 'lexical' && embedder && !vectorUsable) {
    logger.warn(
      { documentId: input.documentId, documentModel: input.documentEmbeddingModel, embedder: embedder.model },
      'document was embedded with another model; using lexical retrieval',
    );
  }

  const [lexical, vector] = await Promise.all([
    strategy === 'vector'
      ? Promise.resolve<ScoredChunkId[]>([])
      : searchLexical(pool, input.documentId, input.query, settings.candidates),
    vectorUsable ? vectorSearch(deps, input, settings.candidates) : Promise.resolve<ScoredChunkId[]>([]),
  ]);

  const fused = reciprocalRankFusion(
    [lexical.map((r) => r.id), vector.map((r) => r.id)],
    settings.rrfK,
  ).slice(0, settings.topK);
  if (fused.length === 0) {
    const chunks = await listChunks(pool, input.documentId, { limit: Math.min(settings.topK, 3), offset: 0 });
    return result(
      'lexical',
      chunks.map((chunk, i) => ({ chunk, rank: i + 1, score: 0, lexicalRank: null, vectorRank: null })),
    );
  }

  const byId = new Map(
    (
      await getChunksByIds(
        pool,
        input.documentId,
        fused.map((f) => f.id),
      )
    ).map((c) => [c.id, c]),
  );
  const passages = fused.flatMap((f, i) => {
    const chunk = byId.get(f.id);
    return chunk
      ? [
          {
            chunk,
            rank: i + 1,
            score: f.score,
            lexicalRank: f.ranks[0] ?? null,
            vectorRank: f.ranks[1] ?? null,
          },
        ]
      : [];
  });
  const used: RetrievalTrace['strategy'] =
    lexical.length > 0 && vector.length > 0 ? 'hybrid' : vector.length > 0 ? 'vector' : 'lexical';
  return result(used, passages);
}

async function vectorSearch(
  deps: RetrieverDeps,
  input: RetrievalInput,
  limit: number,
): Promise<ScoredChunkId[]> {
  try {
    const embedding = await deps.embedder!.embedQuery(input.query);
    return await searchVector(deps.pool, input.documentId, embedding, deps.embedder!.model, limit);
  } catch (error) {
    deps.logger.warn(
      { err: error, documentId: input.documentId },
      'vector search failed; using lexical results only',
    );
    return [];
  }
}

function result(strategy: RetrievalTrace['strategy'], passages: RetrievedPassage[]): RetrievalResult {
  const ordered = [...passages].sort((a, b) => a.chunk.ordinal - b.chunk.ordinal);
  return {
    passages: ordered,
    trace: {
      strategy,
      passages: passages.map((p) => ({
        chunkId: p.chunk.id,
        rank: p.rank,
        score: Number(p.score.toFixed(6)),
        lexicalRank: p.lexicalRank,
        vectorRank: p.vectorRank,
      })),
    },
  };
}
