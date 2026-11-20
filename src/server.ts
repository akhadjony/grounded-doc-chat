import { loadConfig } from './config.js';
import { createContainer } from './container.js';
import { buildApp } from './api/app.js';

const config = loadConfig();
const container = createContainer(config, 'api');
const app = await buildApp(container);

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  container.logger.info({ signal }, 'shutting down api');
  // app.close() closes open SSE streams (see the onClose hook in the messages routes) and
  // waits for in-flight requests before the connections are released.
  await app.close();
  await container.close();
  process.exit(0);
}
process.once('SIGINT', () => void shutdown('SIGINT'));
process.once('SIGTERM', () => void shutdown('SIGTERM'));

try {
  await app.listen({ host: config.http.host, port: config.http.port });
} catch (error) {
  container.logger.fatal({ err: error }, 'failed to start api');
  await container.close();
  process.exit(1);
}
