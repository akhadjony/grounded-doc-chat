import type { Queryable } from './pool.js';

export interface ChunkRow {
  id: string;
  document_id: string;
  ordinal: number;
  content: string;
  start_offset: number;
  end_offset: number;
  section_path: string[];
  section_title: string;
  page_start: number | null;
  page_end: number | null;
  token_estimate: number;
}

export interface NewChunk {
  ordinal: number;
  content: string;
  startOffset: number;
  endOffset: number;
  sectionPath: string[];
  pageStart: number | null;
  pageEnd: number | null;
  tokenEstimate: number;
  embedding: number[] | null;
}

const COLUMNS = `id, document_id, ordinal, content, start_offset, end_offset, section_path, section_title,
  page_start, page_end, token_estimate`;

const PARAMS_PER_ROW = 12;
// 200 rows x 12 parameters stays far below Postgres' 65,535 parameter limit.
const INSERT_BATCH = 200;

/** Replaces all chunks of a document. Call inside the transaction that marks the document ready. */
export async function replaceChunks(
  db: Queryable,
  documentId: string,
  chunks: NewChunk[],
  embeddingModel: string | null,
): Promise<void> {
  await db.query('DELETE FROM chunks WHERE document_id = $1', [documentId]);
  for (let i = 0; i < chunks.length; i += INSERT_BATCH) {
    const batch = chunks.slice(i, i + INSERT_BATCH);
    const values: unknown[] = [];
    const tuples = batch.map((chunk, j) => {
      values.push(
        documentId,
        chunk.ordinal,
        chunk.content,
        chunk.startOffset,
        chunk.endOffset,
        chunk.sectionPath,
        chunk.sectionPath.join(' > '),
        chunk.pageStart,
        chunk.pageEnd,
        chunk.tokenEstimate,
        chunk.embedding ? toVectorLiteral(chunk.embedding) : null,
        chunk.embedding ? embeddingModel : null,
      );
      const p = (n: number): string => `$${j * PARAMS_PER_ROW + n}`;
      return `(${p(1)}, ${p(2)}, ${p(3)}, ${p(4)}, ${p(5)}, ${p(6)}::text[], ${p(7)}, ${p(8)}, ${p(9)}, ${p(10)}, ${p(11)}::vector, ${p(12)})`;
    });
    await db.query(
      `INSERT INTO chunks (document_id, ordinal, content, start_offset, end_offset, section_path, section_title,
         page_start, page_end, token_estimate, embedding, embedding_model)
       VALUES ${tuples.join(', ')}`,
      values,
    );
  }
}

export async function listChunks(
  db: Queryable,
  documentId: string,
  options: { limit: number; offset: number },
): Promise<ChunkRow[]> {
  const { rows } = await db.query<ChunkRow>(
    `SELECT ${COLUMNS} FROM chunks WHERE document_id = $1 ORDER BY ordinal LIMIT $2 OFFSET $3`,
    [documentId, options.limit, options.offset],
  );
  return rows;
}

export async function getChunksByIds(db: Queryable, documentId: string, ids: string[]): Promise<ChunkRow[]> {
  if (ids.length === 0) return [];
  const { rows } = await db.query<ChunkRow>(
    `SELECT ${COLUMNS} FROM chunks WHERE document_id = $1 AND id = ANY($2::uuid[]) ORDER BY ordinal`,
    [documentId, ids],
  );
  return rows;
}

export function toVectorLiteral(vector: number[]): string {
  return `[${vector.join(',')}]`;
}

export async function countChunks(db: Queryable, documentId: string): Promise<number> {
  const { rows } = await db.query<{ n: number }>(
    'SELECT count(*)::int AS n FROM chunks WHERE document_id = $1',
    [documentId],
  );
  return rows[0]?.n ?? 0;
}

export interface ScoredChunkId {
  id: string;
  score: number;
}

/**
 * Full-text search within one document. The question's stemmed lexemes are OR-ed together:
 * `plainto_tsquery` would AND every word, so natural-language questions would rarely match.
 * Stopword-only questions produce no query and no results.
 */
export async function searchLexical(
  db: Queryable,
  documentId: string,
  query: string,
  limit: number,
): Promise<ScoredChunkId[]> {
  const { rows } = await db.query<ScoredChunkId>(
    `WITH q AS (
       SELECT to_tsquery('simple', string_agg(quote_literal(lexeme), ' | ')) AS query
       FROM unnest(to_tsvector('english', $2))
     )
     SELECT c.id, ts_rank(c.search_vector, q.query, 1) AS score
     FROM chunks c, q
     WHERE c.document_id = $1 AND q.query IS NOT NULL AND c.search_vector @@ q.query
     ORDER BY score DESC, c.ordinal
     LIMIT $3`,
    [documentId, query, limit],
  );
  return rows;
}

/**
 * Exact cosine search over one document's chunks. A document has tens to hundreds of chunks, so a
 * filtered sequential scan is fast and exact; an ANN index over all documents would have to
 * post-filter by document (see docs/DESIGN.md §4.4).
 */
export async function searchVector(
  db: Queryable,
  documentId: string,
  embedding: number[],
  model: string,
  limit: number,
): Promise<ScoredChunkId[]> {
  const { rows } = await db.query<ScoredChunkId>(
    `SELECT id, 1 - (embedding <=> $2::vector) AS score
     FROM chunks
     WHERE document_id = $1 AND embedding_model = $3 AND embedding IS NOT NULL
     ORDER BY embedding <=> $2::vector, ordinal
     LIMIT $4`,
    [documentId, toVectorLiteral(embedding), model, limit],
  );
  return rows;
}
