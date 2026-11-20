import type { Worker } from 'bullmq';
import type { Container } from './container.js';
import { createRedis } from './queue/redis.js';
import { createEmbedder, type Embedder } from './retrieval/embeddings/embedder.js';
import { createIngestionWorker } from './ingestion/worker.js';
import { createAnswerWorker } from './answering/worker.js';
import { createChatModel } from './answering/llm/factory.js';
import type { ChatModel } from './answering/llm/chat-model.js';
import { startSweeper } from './maintenance/sweeper.js';

export interface WorkerOverrides {
  /** Replace the configured embedder (tests inject failing or fake ones). `null` disables vectors. */
  embedder?: Embedder | null;
  /** Replace the configured language model (tests inject scripted or slow ones). */
  chatModel?: ChatModel;
  /** The periodic sweeper (docs/DESIGN.md §7); tests drive `sweep()` directly instead. */
  sweeper?: boolean;
}

export interface RunningWorkers {
  embedder: Embedder | null;
  chatModel: ChatModel;
  close(): Promise<void>;
}

/** Starts every background worker of the worker process. Also used in-process by integration tests. */
export function startWorkers(container: Container, overrides: WorkerOverrides = {}): RunningWorkers {
  const { config, logger, pool } = container;
  const embedder =
    overrides.embedder !== undefined ? overrides.embedder : createEmbedder(config.embeddings, logger);

  const blocking = createRedis(config.redisUrl, 'blocking', 'worker-blocking');
  blocking.on('error', (err) => logger.warn({ err: err.message }, 'redis worker connection error'));

  const chatModel = overrides.chatModel ?? createChatModel(config);
  const workers: Worker[] = [
    createIngestionWorker({ pool, embedder, config, logger }, blocking),
    createAnswerWorker({ pool, redis: container.redis, chatModel, embedder, config, logger }, blocking),
  ];
  for (const worker of workers) {
    worker.on('error', (err) => logger.error({ err, queue: worker.name }, 'worker error'));
  }

  const sweeper =
    overrides.sweeper === false
      ? null
      : startSweeper({ pool, redis: container.redis, queues: container.queues, config, logger }, blocking);
  sweeper?.catch((err: unknown) => logger.error({ err }, 'could not start the sweeper'));

  if (embedder?.warmUp) {
    embedder.warmUp().catch((err: unknown) => logger.warn({ err }, 'embedding model warm-up failed'));
  }

  return {
    embedder,
    chatModel,
    async close() {
      // Lets in-flight jobs finish; BullMQ re-queues anything still running if we are killed.
      await Promise.allSettled([...workers.map((w) => w.close()), sweeper?.then((s) => s.close())]);
      await blocking.quit().catch(() => undefined);
    },
  };
}
