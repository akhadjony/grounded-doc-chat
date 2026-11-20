import { loadConfig } from './config.js';
import { createLogger } from './logger.js';
import { createPool } from './db/pool.js';
import { runMigrations } from './db/migrator.js';

const config = loadConfig();
const logger = createLogger(config, { process: 'migrate' });
const pool = createPool(config.databaseUrl, 1);

try {
  const applied = await runMigrations(pool, logger);
  logger.info({ applied: applied.length }, applied.length ? 'migrations complete' : 'schema up to date');
} catch (error) {
  logger.error({ err: error }, 'migration failed');
  process.exitCode = 1;
} finally {
  await pool.end();
}
