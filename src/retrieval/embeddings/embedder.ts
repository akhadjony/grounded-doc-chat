import type { Config } from '../../config.js';
import type { Logger } from '../../logger.js';
import { FakeEmbedder } from './fake.js';
import { LocalEmbedder } from './local.js';
import { OpenAiCompatibleEmbedder } from './openai.js';

/**
 * Turns text into vectors. Vectors from different models are never compared: every chunk records
 * `model`, and retrieval only uses vectors of the configured model.
 */
export interface Embedder {
  readonly model: string;
  embedDocuments(texts: string[]): Promise<number[][]>;
  embedQuery(text: string): Promise<number[]>;
  /** Optional: load weights ahead of the first job. */
  warmUp?(): Promise<void>;
}

/** Returns null when dense retrieval is disabled (`EMBEDDINGS_PROVIDER=none`). */
export function createEmbedder(config: Config['embeddings'], logger: Logger): Embedder | null {
  switch (config.provider) {
    case 'none':
      return null;
    case 'fake':
      return new FakeEmbedder(config.model);
    case 'local':
      return new LocalEmbedder(config.model, config.cacheDir, logger);
    case 'openai':
      return new OpenAiCompatibleEmbedder(config.model, config.openai.baseUrl, config.openai.apiKey);
  }
}

/**
 * What we embed for a chunk: document title and section breadcrumb before the text
 * ("contextual chunk headers"), so a chunk that says "it" still lands near questions about its topic.
 */
export function chunkEmbeddingInput(title: string, sectionPath: string[], content: string): string {
  const header = [title, sectionPath.join(' > ')].filter(Boolean).join('\n');
  return header ? `${header}\n\n${content}` : content;
}
