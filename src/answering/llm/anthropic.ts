import Anthropic from '@anthropic-ai/sdk';
import type { Effort } from '../../config.js';
import { buildSystemPrompt, passageTitle, questionBlock } from '../prompt.js';
import type { ModelEvent } from '../types.js';
import {
  ModelError,
  stripMarkers,
  type AnswerRequest,
  type ChatModel,
  type CompletionRequest,
} from './chat-model.js';

export interface AnthropicSettings {
  model: string;
  effort: Effort;
  /** Server-side refusal fallbacks (beta). */
  fallbacks: boolean;
  maxTokens: number;
}

/** The subset of the SDK client this adapter uses; tests inject a fake with the same shape. */
export type AnthropicClient = Pick<Anthropic, 'beta'>;

const FALLBACK_BETA = 'server-side-fallback-2026-07-01';

/**
 * Claude with native citations: passages are sent as `document` blocks with citations enabled, and
 * the API returns character spans into them. Citations of a text block are emitted when the block
 * ends, so markers land after the text they support.
 */
export class AnthropicChatModel implements ChatModel {
  readonly provider = 'anthropic' as const;
  private client: AnthropicClient | null;

  constructor(
    private readonly settings: AnthropicSettings,
    client?: AnthropicClient,
  ) {
    this.client = client ?? null;
  }

  get model(): string {
    return this.settings.model;
  }

  async *streamAnswer(request: AnswerRequest): AsyncIterable<ModelEvent> {
    const params: Anthropic.Beta.Messages.MessageCreateParamsStreaming = {
      model: this.settings.model,
      max_tokens: this.settings.maxTokens,
      stream: true,
      system: buildSystemPrompt(request.documentTitle, 'native'),
      thinking: { type: 'adaptive' },
      output_config: { effort: this.settings.effort },
      messages: [
        ...request.history.map((turn) => ({ role: turn.role, content: stripMarkers(turn.content) })),
        {
          role: 'user',
          content: [
            ...request.passages.map((passage) => ({
              type: 'document' as const,
              source: { type: 'text' as const, media_type: 'text/plain' as const, data: passage.content },
              title: passageTitle(passage),
              citations: { enabled: true },
            })),
            { type: 'text', text: questionBlock(request.question) },
          ],
        },
      ],
      ...this.fallbackParams(),
    };

    let stream;
    try {
      stream = this.getClient().beta.messages.stream(params, { signal: request.signal });
    } catch (error) {
      throw toModelError(error);
    }

    let pending: ModelEvent[] = [];
    try {
      for await (const event of stream) {
        if (event.type === 'content_block_start') {
          pending = [];
        } else if (event.type === 'content_block_delta') {
          if (event.delta.type === 'text_delta') {
            yield { type: 'text', text: event.delta.text };
          } else if (
            event.delta.type === 'citations_delta' &&
            event.delta.citation.type === 'char_location'
          ) {
            const citation = event.delta.citation;
            pending.push({
              type: 'citation',
              passageIndex: citation.document_index + 1,
              quote: citation.cited_text,
              span: { start: citation.start_char_index, end: citation.end_char_index },
            });
          }
        } else if (event.type === 'content_block_stop') {
          yield* pending;
          pending = [];
        }
      }
      const final = await stream.finalMessage();
      if (final.stop_reason === 'refusal') {
        throw new ModelError('LLM_REFUSED', 'The model declined to answer this question.', false);
      }
      yield {
        type: 'done',
        model: final.model,
        stopReason: final.stop_reason,
        usage: {
          inputTokens: final.usage.input_tokens,
          outputTokens: final.usage.output_tokens,
          ...(final.usage.cache_read_input_tokens
            ? { cacheReadInputTokens: final.usage.cache_read_input_tokens }
            : {}),
        },
      };
    } catch (error) {
      throw toModelError(error);
    }
  }

  async complete(request: CompletionRequest): Promise<string> {
    try {
      const message = await this.getClient().beta.messages.create(
        {
          model: this.settings.model,
          max_tokens: request.maxTokens,
          system: request.system,
          thinking: { type: 'adaptive' },
          output_config: { effort: 'low' },
          messages: [{ role: 'user', content: request.prompt }],
          ...this.fallbackParams(),
        },
        { signal: request.signal },
      );
      if (message.stop_reason === 'refusal') {
        throw new ModelError('LLM_REFUSED', 'The model declined the request.', false);
      }
      return message.content
        .flatMap((block) => (block.type === 'text' ? [block.text] : []))
        .join('')
        .trim();
    } catch (error) {
      throw toModelError(error);
    }
  }

  private fallbackParams(): { betas?: Anthropic.Beta.AnthropicBeta[]; fallbacks?: 'default' } {
    return this.settings.fallbacks ? { betas: [FALLBACK_BETA], fallbacks: 'default' } : {};
  }

  /** Created lazily so a worker without a key can still prepare documents. */
  private getClient(): AnthropicClient {
    if (!this.client) {
      if (!process.env.ANTHROPIC_API_KEY && !process.env.ANTHROPIC_AUTH_TOKEN) {
        throw new ModelError(
          'LLM_AUTH',
          'ANTHROPIC_API_KEY is not set. Configure it, or set LLM_PROVIDER to openai or fake.',
          false,
        );
      }
      this.client = new Anthropic({ maxRetries: 2, timeout: 120_000 });
    }
    return this.client;
  }
}

/** Maps SDK errors to stable codes. Typed classes and status codes, never message strings. */
export function toModelError(error: unknown): ModelError {
  if (error instanceof ModelError) return error;
  if (error instanceof Anthropic.APIUserAbortError) {
    return new ModelError('GENERATION_TIMEOUT', 'The answer took too long and was stopped.', true, {
      cause: error,
    });
  }
  if (error instanceof Anthropic.APIConnectionError) {
    return new ModelError('LLM_UNAVAILABLE', 'The language model could not be reached.', true, {
      cause: error,
    });
  }
  if (error instanceof Anthropic.APIError) {
    // APIError's status is generic over subclasses; normalize it to a number.
    const status: number = typeof error.status === 'number' ? error.status : 0;
    if (status === 401 || status === 403) {
      return new ModelError('LLM_AUTH', 'The language model rejected our credentials.', false, {
        cause: error,
      });
    }
    if (status === 429) {
      return new ModelError(
        'LLM_RATE_LIMITED',
        'The language model is rate-limited. Try again shortly.',
        true,
        {
          cause: error,
        },
      );
    }
    if (status >= 500) {
      return new ModelError('LLM_UNAVAILABLE', 'The language model is temporarily unavailable.', true, {
        cause: error,
      });
    }
    return new ModelError('LLM_BAD_REQUEST', 'The language model rejected the request.', false, {
      cause: error,
    });
  }
  if (error instanceof Error && error.name === 'AbortError') {
    return new ModelError('GENERATION_TIMEOUT', 'The answer took too long and was stopped.', true, {
      cause: error,
    });
  }
  return new ModelError('LLM_UNAVAILABLE', 'The language model failed unexpectedly.', true, { cause: error });
}
