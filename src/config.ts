/**
 * Configuration is read once from the environment and validated up front, so a misconfigured
 * process fails at start-up with every problem listed, instead of failing on the first request.
 */

export type LlmProvider = 'anthropic' | 'openai' | 'fake';
export type EmbeddingsProvider = 'local' | 'openai' | 'fake' | 'none';
export type AuthMode = 'single-user' | 'header';
export type QueryRewriteMode = 'llm' | 'heuristic' | 'off';
export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export interface Config {
  env: 'development' | 'production' | 'test';
  logLevel: string;
  http: { host: string; port: number; corsOrigin: string };
  databaseUrl: string;
  redisUrl: string;
  auth: { mode: AuthMode; defaultUserId: string };
  limits: { maxUploadBytes: number; maxDocumentChars: number; maxQuestionChars: number };
  ingestion: {
    concurrency: number;
    attempts: number;
    backoffMs: number;
    chunkTargetChars: number;
    chunkMaxChars: number;
    chunkOverlapChars: number;
  };
  retrieval: { topK: number; candidates: number; rrfK: number };
  answers: {
    concurrency: number;
    historyMessages: number;
    timeoutMs: number;
    streamTtlSeconds: number;
    queryRewrite: QueryRewriteMode;
    rewriteTimeoutMs: number;
    maxTokens: number;
    sseHeartbeatMs: number;
  };
  sweeper: { intervalMs: number; queuedAfterMs: number; processingAfterMs: number; answerAfterMs: number };
  llm: {
    provider: LlmProvider;
    anthropic: { model: string; effort: Effort; fallbacks: boolean };
    openai: {
      baseUrl: string;
      apiKey: string | undefined;
      model: string;
      reasoningEffort: string | undefined;
    };
  };
  embeddings: {
    provider: EmbeddingsProvider;
    model: string;
    batchSize: number;
    cacheDir: string;
    openai: { baseUrl: string; apiKey: string | undefined };
  };
}

export class ConfigError extends Error {
  constructor(readonly problems: string[]) {
    super(`Invalid configuration:\n  - ${problems.join('\n  - ')}`);
    this.name = 'ConfigError';
  }
}

const DEFAULT_EMBEDDING_MODELS: Record<EmbeddingsProvider, string> = {
  local: 'Xenova/bge-small-en-v1.5',
  openai: 'text-embedding-3-small',
  fake: 'fake-hash-v1',
  none: 'none',
};

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const problems: string[] = [];
  const read = new EnvReader(env, problems);

  const embeddingsProvider = read.oneOf('EMBEDDINGS_PROVIDER', ['local', 'openai', 'fake', 'none'], 'local');
  const openaiBaseUrl = read.str('OPENAI_BASE_URL', 'https://api.openai.com/v1');
  const openaiApiKey = read.optional('OPENAI_API_KEY');

  const config: Config = {
    env: read.oneOf('NODE_ENV', ['development', 'production', 'test'], 'development'),
    logLevel: read.oneOf('LOG_LEVEL', ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'], 'info'),
    http: {
      host: read.str('HOST', '0.0.0.0'),
      port: read.int('PORT', 3000, 1, 65535),
      corsOrigin: read.str('CORS_ORIGIN', '*'),
    },
    databaseUrl: read.str('DATABASE_URL', 'postgres://docchat:docchat@localhost:5432/docchat'),
    redisUrl: read.str('REDIS_URL', 'redis://localhost:6379'),
    auth: {
      mode: read.oneOf('AUTH_MODE', ['single-user', 'header'], 'single-user'),
      defaultUserId: read.str('DEFAULT_USER_ID', 'local-user'),
    },
    limits: {
      maxUploadBytes: read.int('MAX_UPLOAD_BYTES', 20 * 1024 * 1024, 1024, 200 * 1024 * 1024),
      maxDocumentChars: read.int('MAX_DOCUMENT_CHARS', 1_500_000, 1_000, 20_000_000),
      maxQuestionChars: read.int('MAX_QUESTION_CHARS', 4_000, 10, 100_000),
    },
    ingestion: {
      concurrency: read.int('INGESTION_CONCURRENCY', 2, 1, 64),
      attempts: read.int('INGESTION_ATTEMPTS', 3, 1, 20),
      backoffMs: read.int('INGESTION_BACKOFF_MS', 2_000, 0, 600_000),
      chunkTargetChars: read.int('CHUNK_TARGET_CHARS', 1_100, 200, 8_000),
      chunkMaxChars: read.int('CHUNK_MAX_CHARS', 1_600, 300, 12_000),
      chunkOverlapChars: read.int('CHUNK_OVERLAP_CHARS', 200, 0, 2_000),
    },
    retrieval: {
      topK: read.int('RETRIEVAL_TOP_K', 8, 1, 50),
      candidates: read.int('RETRIEVAL_CANDIDATES', 40, 1, 500),
      rrfK: read.int('RETRIEVAL_RRF_K', 60, 1, 1_000),
    },
    answers: {
      concurrency: read.int('ANSWER_CONCURRENCY', 8, 1, 256),
      historyMessages: read.int('ANSWER_HISTORY_MESSAGES', 6, 0, 100),
      timeoutMs: read.int('ANSWER_TIMEOUT_MS', 180_000, 1_000, 3_600_000),
      streamTtlSeconds: read.int('ANSWER_STREAM_TTL_SECONDS', 3_600, 60, 7 * 24 * 3_600),
      queryRewrite: read.oneOf('QUERY_REWRITE', ['llm', 'heuristic', 'off'], 'llm'),
      rewriteTimeoutMs: read.int('QUERY_REWRITE_TIMEOUT_MS', 8_000, 100, 120_000),
      maxTokens: read.int('ANSWER_MAX_TOKENS', 16_000, 256, 128_000),
      sseHeartbeatMs: read.int('SSE_HEARTBEAT_MS', 15_000, 100, 120_000),
    },
    sweeper: {
      intervalMs: read.int('SWEEPER_INTERVAL_MS', 60_000, 1_000, 3_600_000),
      queuedAfterMs: read.int('SWEEPER_QUEUED_AFTER_MS', 120_000, 1_000, 86_400_000),
      processingAfterMs: read.int('SWEEPER_PROCESSING_AFTER_MS', 600_000, 1_000, 86_400_000),
      answerAfterMs: read.int('SWEEPER_ANSWER_AFTER_MS', 300_000, 1_000, 86_400_000),
    },
    llm: {
      provider: read.oneOf('LLM_PROVIDER', ['anthropic', 'openai', 'fake'], 'anthropic'),
      anthropic: {
        model: read.str('ANTHROPIC_MODEL', 'claude-opus-5-5'),
        effort: read.oneOf('ANTHROPIC_EFFORT', ['low', 'medium', 'high', 'xhigh', 'max'], 'low'),
        fallbacks: read.bool('ANTHROPIC_FALLBACKS', true),
      },
      openai: {
        baseUrl: openaiBaseUrl,
        apiKey: openaiApiKey,
        model: read.str('OPENAI_MODEL', 'gpt-oss:20b'),
        reasoningEffort: read.optional('OPENAI_REASONING_EFFORT'),
      },
    },
    embeddings: {
      provider: embeddingsProvider,
      model: read.str('EMBEDDINGS_MODEL', DEFAULT_EMBEDDING_MODELS[embeddingsProvider]),
      batchSize: read.int('EMBEDDINGS_BATCH_SIZE', 32, 1, 2_048),
      cacheDir: read.str('MODEL_CACHE_DIR', '.cache/models'),
      openai: {
        baseUrl: read.str('EMBEDDINGS_BASE_URL', openaiBaseUrl),
        apiKey: read.optional('EMBEDDINGS_API_KEY') ?? openaiApiKey,
      },
    },
  };

  if (config.ingestion.chunkMaxChars < config.ingestion.chunkTargetChars) {
    problems.push('CHUNK_MAX_CHARS must be >= CHUNK_TARGET_CHARS');
  }
  if (config.ingestion.chunkOverlapChars >= config.ingestion.chunkTargetChars) {
    problems.push('CHUNK_OVERLAP_CHARS must be smaller than CHUNK_TARGET_CHARS');
  }
  if (config.retrieval.candidates < config.retrieval.topK) {
    problems.push('RETRIEVAL_CANDIDATES must be >= RETRIEVAL_TOP_K');
  }
  if (problems.length > 0) throw new ConfigError(problems);
  return config;
}

class EnvReader {
  constructor(
    private readonly env: NodeJS.ProcessEnv,
    private readonly problems: string[],
  ) {}

  optional(name: string): string | undefined {
    const value = this.env[name]?.trim();
    return value === undefined || value === '' ? undefined : value;
  }

  str(name: string, fallback: string): string {
    return this.optional(name) ?? fallback;
  }

  int(name: string, fallback: number, min: number, max: number): number {
    const raw = this.optional(name);
    if (raw === undefined) return fallback;
    const value = Number(raw.replaceAll('_', ''));
    if (!Number.isInteger(value) || value < min || value > max) {
      this.problems.push(`${name} must be an integer between ${min} and ${max} (got "${raw}")`);
      return fallback;
    }
    return value;
  }

  bool(name: string, fallback: boolean): boolean {
    const raw = this.optional(name)?.toLowerCase();
    if (raw === undefined) return fallback;
    if (['1', 'true', 'yes', 'on'].includes(raw)) return true;
    if (['0', 'false', 'no', 'off'].includes(raw)) return false;
    this.problems.push(`${name} must be a boolean (got "${raw}")`);
    return fallback;
  }

  oneOf<const T extends string>(name: string, values: readonly T[], fallback: T): T {
    const raw = this.optional(name);
    if (raw === undefined) return fallback;
    if ((values as readonly string[]).includes(raw)) return raw as T;
    this.problems.push(`${name} must be one of ${values.join(', ')} (got "${raw}")`);
    return fallback;
  }
}
