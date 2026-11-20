import type { Redis } from 'ioredis';
import type { Logger } from '../logger.js';

/**
 * The per-answer event log. The worker appends events to a Redis Stream; any API instance replays
 * and tails it for SSE clients, resuming from Last-Event-ID (= the stream entry id). This decouples
 * generation from HTTP connections: a dropped client loses nothing, and no sticky sessions are needed.
 */
export type StreamEventName = 'status' | 'delta' | 'citation' | 'done' | 'error';

export interface StreamEntry {
  id: string;
  event: StreamEventName;
  /** JSON payload, forwarded to SSE clients unchanged. */
  data: string;
}

export const TERMINAL_EVENTS: ReadonlySet<StreamEventName> = new Set(['done', 'error']);

export function answerStreamKey(messageId: string, generation: number): string {
  return `answer:${messageId}:${generation}`;
}

// An answer is at most a few hundred events after coalescing; the cap only guards against bugs.
const MAX_STREAM_LENGTH = 10_000;

export class AnswerEventPublisher {
  private chain: Promise<void> = Promise.resolve();
  private pendingDelta = '';
  private timer: NodeJS.Timeout | null = null;
  private expirySet = false;
  private failures = 0;

  constructor(
    private readonly redis: Redis,
    readonly key: string,
    private readonly ttlSeconds: number,
    private readonly logger: Logger,
    private readonly coalesceMs = 50,
  ) {}

  /**
   * Token deltas are coalesced (~50 ms) to keep the number of stream entries and SSE frames low; any
   * other event flushes pending text first, so ordering is preserved.
   */
  delta(text: string): void {
    if (!text) return;
    this.pendingDelta += text;
    this.timer ??= setTimeout(() => this.flushDelta(), this.coalesceMs);
  }

  async publish(event: Exclude<StreamEventName, 'delta'>, data: unknown): Promise<void> {
    this.flushDelta();
    this.append(event, JSON.stringify(data));
    await this.chain;
  }

  /** Flushes pending text, waits for all writes, and sets the retention period of the stream. */
  async close(): Promise<void> {
    this.flushDelta();
    this.chain = this.chain.then(async () => {
      await this.redis.expire(this.key, this.ttlSeconds).catch(() => undefined);
    });
    await this.chain;
    if (this.failures > 0)
      this.logger.warn({ key: this.key, failures: this.failures }, 'some answer events were not published');
  }

  private flushDelta(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.pendingDelta) {
      this.append('delta', JSON.stringify({ text: this.pendingDelta }));
      this.pendingDelta = '';
    }
  }

  /** Writes are chained so they reach Redis in order. Publishing problems never fail an answer:
   *  the final result is persisted in Postgres and served by GET /v1/messages/:id regardless. */
  private append(event: StreamEventName, data: string): void {
    this.chain = this.chain.then(async () => {
      try {
        await this.redis.xadd(this.key, 'MAXLEN', '~', MAX_STREAM_LENGTH, '*', 'event', event, 'data', data);
        if (!this.expirySet) {
          // Safety net for a worker that dies mid-answer: the stream still expires.
          await this.redis.expire(this.key, this.ttlSeconds * 2);
          this.expirySet = true;
        }
      } catch (error) {
        this.failures++;
        if (this.failures === 1)
          this.logger.warn({ err: error, key: this.key }, 'failed to publish answer event');
      }
    });
  }
}

/** Blocking read of entries after `lastId`; null when nothing arrived within `blockMs`. */
export async function readStreamEntries(
  redis: Redis,
  key: string,
  lastId: string,
  blockMs: number,
): Promise<StreamEntry[] | null> {
  const reply = await redis.xread('BLOCK', blockMs, 'STREAMS', key, lastId);
  if (!reply || reply.length === 0) return null;
  return reply[0]![1].map(([id, fields]) => toEntry(id, fields));
}

export async function streamExists(redis: Redis, key: string): Promise<boolean> {
  return (await redis.exists(key)) === 1;
}

function toEntry(id: string, fields: string[]): StreamEntry {
  const map: Record<string, string> = {};
  for (let i = 0; i + 1 < fields.length; i += 2) map[fields[i]!] = fields[i + 1]!;
  return { id, event: (map.event ?? 'status') as StreamEventName, data: map.data ?? '{}' };
}
