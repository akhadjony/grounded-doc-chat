/**
 * Downloads the local embedding model into MODEL_CACHE_DIR. Run at Docker build time so containers
 * start without network access and the first document doesn't wait for a download.
 */
import { loadConfig } from './config.js';
import { createLogger } from './logger.js';
import { LocalEmbedder } from './retrieval/embeddings/local.js';

const config = loadConfig();
const logger = createLogger(config, { process: 'download-model' });

if (config.embeddings.provider !== 'local') {
  logger.info({ provider: config.embeddings.provider }, 'embeddings are not local; nothing to download');
} else {
  const embedder = new LocalEmbedder(config.embeddings.model, config.embeddings.cacheDir, logger);
  // A dropped connection during `docker build` should not fail the whole build: retry with backoff
  // (LocalEmbedder forgets a failed load, so each attempt starts a fresh download).
  for (let attempt = 1; ; attempt++) {
    try {
      const vector = await embedder.embedQuery('warm-up');
      logger.info(
        { model: embedder.model, dimensions: vector.length, cacheDir: config.embeddings.cacheDir },
        'model ready',
      );
      break;
    } catch (error) {
      if (attempt >= 4) throw error;
      logger.warn({ err: error, attempt }, 'model download failed; retrying');
      await new Promise((resolve) => setTimeout(resolve, 5_000 * attempt));
    }
  }
}
