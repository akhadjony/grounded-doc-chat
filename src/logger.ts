import { pino, type Logger } from 'pino';
import type { Config } from './config.js';

export type { Logger };

/**
 * JSON logs everywhere (pipe through `pino-pretty` locally if you want colours).
 * Document text, questions and answers must never be logged; only ids and sizes.
 */
export function createLogger(
  config: Pick<Config, 'logLevel'>,
  bindings: Record<string, string> = {},
): Logger {
  return pino({
    level: config.logLevel,
    base: { service: 'grounded-doc-chat', ...bindings },
    redact: {
      paths: ['req.headers.authorization', 'req.headers.cookie', '*.apiKey', '*.api_key'],
      remove: true,
    },
  });
}
