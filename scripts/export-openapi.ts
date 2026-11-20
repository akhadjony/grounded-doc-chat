/**
 * Writes docs/openapi.json from the route schemas (the same ones used for validation), so the
 * committed spec cannot drift from the code. Needs no running services. Run: npm run openapi
 */
import { writeFileSync } from 'node:fs';
import { Redis } from 'ioredis';
import { loadConfig } from '../src/config.js';
import { createLogger } from '../src/logger.js';
import { createPool } from '../src/db/pool.js';
import { createQueues } from '../src/queue/queues.js';
import { buildApp } from '../src/api/app.js';

const config = loadConfig({ ...process.env, LOG_LEVEL: 'silent' });
const redis = new Redis(config.redisUrl, { lazyConnect: true, maxRetriesPerRequest: 0 });
const pool = createPool(config.databaseUrl, 1);
const queues = createQueues(redis, config);
const app = await buildApp({ config, logger: createLogger(config), pool, redis, queues });
await app.ready();

const spec = app.swagger() as { servers?: unknown };
spec.servers = [{ url: 'http://localhost:3000', description: 'Local (docker compose)' }];
writeFileSync(new URL('../docs/openapi.json', import.meta.url), `${JSON.stringify(spec, null, 2)}\n`);
console.log('wrote docs/openapi.json');

redis.disconnect();
await pool.end();
process.exit(0);
