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
