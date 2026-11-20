import { loadConfig } from './config.js';
import { createContainer } from './container.js';
import { startWorkers } from './workers.js';

const config = loadConfig();
const container = createContainer(config, 'worker');
const workers = startWorkers(container);
container.logger.info(
  {
    llm: config.llm.provider,
    llmModel: workers.chatModel.model,
    embeddings: config.embeddings.provider,
    model: workers.embedder?.model ?? null,
  },
  'workers started',
);

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  container.logger.info({ signal }, 'shutting down workers');
  await workers.close();
  await container.close();
  process.exit(0);
}
process.once('SIGINT', () => void shutdown('SIGINT'));
process.once('SIGTERM', () => void shutdown('SIGTERM'));
