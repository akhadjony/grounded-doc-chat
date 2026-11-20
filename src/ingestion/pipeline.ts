import type { Config } from '../config.js';
import type { Logger } from '../logger.js';
import { withTransaction, type Pool } from '../db/pool.js';
import {
  claimDocumentForProcessing,
  getDocumentSource,
  markDocumentReady,
  type DocumentRow,
} from '../db/documents.repo.js';
import { replaceChunks } from '../db/chunks.repo.js';
import type { IngestionJob } from '../queue/queues.js';
import { chunkEmbeddingInput, type Embedder } from '../retrieval/embeddings/embedder.js';
import { chunkDocument, type ChunkDraft } from './chunker.js';
import { PermanentIngestionError, TransientIngestionError } from './errors.js';
import { extractText } from './extract.js';
import { buildCanonicalText } from './normalize.js';

export interface IngestionDeps {
  pool: Pool;
  embedder: Embedder | null;
  config: Config;
  logger: Logger;
}

export type IngestionOutcome = 'ready' | 'skipped';

class SupersededError extends Error {}

/**
 * Turns an uploaded document into searchable chunks. Idempotent: it claims the document for the
 * job's ingestion run first and replaces chunks in the same transaction that marks it ready, so a
 * duplicated, replayed or stale job either does the same work again or nothing at all.
 */
export async function ingestDocument(deps: IngestionDeps, job: IngestionJob): Promise<IngestionOutcome> {
  const { pool, config, embedder } = deps;
  const doc = await claimDocumentForProcessing(pool, job.documentId, job.run);
  if (!doc) return 'skipped'; // deleted, already finished, or superseded by a newer run
  const log = deps.logger.child({ documentId: doc.id, run: job.run });

  const source = await getDocumentSource(pool, doc.id);
  if (!source) return 'skipped';

  const extracted = await extractText(source, doc.media_type);
  const { content, pages } = buildCanonicalText(extracted);
  validateContent(doc, content, config.limits.maxDocumentChars);

  const chunks = chunkDocument(content, extracted.format, pages, {
    targetChars: config.ingestion.chunkTargetChars,
    maxChars: config.ingestion.chunkMaxChars,
    overlapChars: config.ingestion.chunkOverlapChars,
  });
  const embeddings = embedder ? await embedChunks(embedder, doc, chunks, config.embeddings.batchSize) : null;

  try {
    await withTransaction(pool, async (tx) => {
      await replaceChunks(
        tx,
        doc.id,
        chunks.map((chunk, i) => ({
          ordinal: chunk.ordinal,
          content: chunk.content,
          startOffset: chunk.start,
          endOffset: chunk.end,
          sectionPath: chunk.sectionPath,
          pageStart: chunk.pageStart,
          pageEnd: chunk.pageEnd,
          tokenEstimate: chunk.tokenEstimate,
          embedding: embeddings?.[i] ?? null,
        })),
        embedder?.model ?? null,
      );
      const marked = await markDocumentReady(tx, doc.id, job.run, {
        content,
        pages,
        chunkCount: chunks.length,
        embeddingModel: embedder?.model ?? null,
      });
      // The document was deleted or re-queued while we worked: roll the chunks back.
      if (!marked) throw new SupersededError();
    });
  } catch (error) {
    if (error instanceof SupersededError) return 'skipped';
    throw error;
  }

  log.info(
    { chunks: chunks.length, characters: content.length, pages: pages?.length ?? null },
    'document ready',
  );
  return 'ready';
}

function validateContent(doc: DocumentRow, content: string, maxChars: number): void {
  if (content.length === 0) {
    throw new PermanentIngestionError(
      'EMPTY_DOCUMENT',
      doc.media_type === 'application/pdf'
        ? 'The PDF contains no extractable text. It may be a scanned document; OCR is not supported yet.'
        : 'The document is empty.',
    );
  }
  if (content.length > maxChars) {
    throw new PermanentIngestionError(
      'DOCUMENT_TOO_LARGE',
      `The document has ${content.length.toLocaleString('en')} characters of text; the limit is ${maxChars.toLocaleString('en')}.`,
    );
  }
}

async function embedChunks(
  embedder: Embedder,
  doc: DocumentRow,
  chunks: ChunkDraft[],
  batchSize: number,
): Promise<number[][]> {
  const inputs = chunks.map((c) => chunkEmbeddingInput(doc.title, c.sectionPath, c.content));
  const vectors: number[][] = [];
  try {
    for (let i = 0; i < inputs.length; i += batchSize) {
      vectors.push(...(await embedder.embedDocuments(inputs.slice(i, i + batchSize))));
    }
  } catch (error) {
    throw new TransientIngestionError('EMBEDDING_FAILED', 'The embedding model was unavailable.', {
      cause: error,
    });
  }
  return vectors;
}
