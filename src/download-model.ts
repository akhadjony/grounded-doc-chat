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
  const vector = await embedder.embedQuery('warm-up');
  logger.info(
    { model: embedder.model, dimensions: vector.length, cacheDir: config.embeddings.cacheDir },
    'model ready',
  );
}
