import { createParser, type EventSourceMessage } from 'eventsource-parser';
import { InlineCitationParser } from '../inline-citations.js';
import { buildSystemPrompt, formatPassagesInline, questionBlock } from '../prompt.js';
import type { ModelEvent } from '../types.js';
import type { TokenUsage } from '../../db/messages.repo.js';
import {
  ModelError,
  stripMarkers,
  type AnswerRequest,
  type ChatModel,
  type CompletionRequest,
} from './chat-model.js';

export interface OpenAiCompatibleSettings {
  baseUrl: string;
  apiKey: string | undefined;
  model: string;
  maxTokens: number;
  /** For reasoning models (gpt-oss, o-series); omitted when undefined. */
  reasoningEffort: string | undefined;
}

type Fetch = typeof fetch;

interface ChatChunk {
  model?: string;
  choices?: { delta?: { content?: string | null }; finish_reason?: string | null }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number } | null;
}

/**
 * Any OpenAI-compatible chat completions server (OpenAI, Ollama, vLLM, LM Studio, gateways).
 * These have no native citations, so the model writes <cite passage="N">quote</cite> tags that the
 * InlineCitationParser turns into citation events; the composer verifies every quote.
 */
export class OpenAiCompatibleChatModel implements ChatModel {
  readonly provider = 'openai' as const;

  constructor(
    private readonly settings: OpenAiCompatibleSettings,
    private readonly fetchFn: Fetch = fetch,
  ) {}

  get model(): string {
    return this.settings.model;
  }

  async *streamAnswer(request: AnswerRequest): AsyncIterable<ModelEvent> {
    const response = await this.post(
      {
        model: this.settings.model,
        stream: true,
        stream_options: { include_usage: true },
        max_tokens: this.settings.maxTokens,
        ...(this.settings.reasoningEffort ? { reasoning_effort: this.settings.reasoningEffort } : {}),
        messages: [
          { role: 'system', content: buildSystemPrompt(request.documentTitle, 'inline') },
          ...request.history.map((turn) => ({ role: turn.role, content: stripMarkers(turn.content) })),
          {
            role: 'user',
            content: `${formatPassagesInline(request.passages)}\n\n${questionBlock(request.question)}`,
          },
        ],
      },
      request.signal,
    );
    if (!response.body)
      throw new ModelError('LLM_UNAVAILABLE', 'The language model returned no stream.', true);

    const citations = new InlineCitationParser();
    let model = this.settings.model;
    let usage: TokenUsage | null = null;
    let finishReason: string | null = null;
    let queue: ModelEvent[] = [];
    const parser = createParser({
      onEvent: (message: EventSourceMessage) => {
        if (message.data === '[DONE]') return;
        let chunk: ChatChunk;
        try {
          chunk = JSON.parse(message.data) as ChatChunk;
        } catch {
          return; // tolerate keep-alive comments or partial garbage from proxies
        }
        if (chunk.model) model = chunk.model;
        if (chunk.usage) {
          usage = {
            inputTokens: chunk.usage.prompt_tokens ?? 0,
            outputTokens: chunk.usage.completion_tokens ?? 0,
          };
        }
        const choice = chunk.choices?.[0];
        if (choice?.finish_reason) finishReason = choice.finish_reason;
        const text = choice?.delta?.content;
        if (text) queue.push(...citations.push(text));
      },
    });

    const decoder = new TextDecoder();
    try {
      for await (const bytes of response.body) {
        parser.feed(decoder.decode(bytes as Uint8Array, { stream: true }));
        yield* queue;
        queue = [];
      }
    } catch (error) {
      throw toModelError(error);
    }
    yield* citations.flush();
    yield { type: 'done', model, usage, stopReason: finishReason };
  }

  async complete(request: CompletionRequest): Promise<string> {
    const response = await this.post(
      {
        model: this.settings.model,
        stream: false,
        max_tokens: request.maxTokens,
        ...(this.settings.reasoningEffort ? { reasoning_effort: 'low' } : {}),
        messages: [
          { role: 'system', content: request.system },
          { role: 'user', content: request.prompt },
        ],
      },
      request.signal,
    );
    const body = (await response.json()) as { choices?: { message?: { content?: string | null } }[] };
    return (body.choices?.[0]?.message?.content ?? '').trim();
  }

  /** POST with up to two retries on 429/5xx/network errors, all before any output is produced. */
  private async post(body: unknown, signal: AbortSignal): Promise<Response> {
    let lastError: ModelError | null = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt > 0) await sleep(500 * 2 ** (attempt - 1), signal);
      let response: Response;
      try {
        response = await this.fetchFn(`${this.settings.baseUrl.replace(/\/$/, '')}/chat/completions`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(this.settings.apiKey ? { authorization: `Bearer ${this.settings.apiKey}` } : {}),
          },
          body: JSON.stringify(body),
          signal,
        });
      } catch (error) {
        lastError = toModelError(error);
        if (!lastError.retryable || signal.aborted) throw lastError;
        continue;
      }
      if (response.ok) return response;
      const detail = (await response.text().catch(() => '')).slice(0, 300);
      lastError = statusError(response.status, detail);
      if (!lastError.retryable) throw lastError;
    }
    throw lastError!;
  }
}

function statusError(status: number, detail: string): ModelError {
  if (status === 401 || status === 403)
    return new ModelError('LLM_AUTH', 'The language model rejected our credentials.', false);
  if (status === 429)
    return new ModelError('LLM_RATE_LIMITED', 'The language model is rate-limited. Try again shortly.', true);
  if (status >= 500)
    return new ModelError('LLM_UNAVAILABLE', 'The language model is temporarily unavailable.', true);
  return new ModelError(
    'LLM_BAD_REQUEST',
    `The language model rejected the request (HTTP ${status}): ${detail}`,
    false,
  );
}

function toModelError(error: unknown): ModelError {
  if (error instanceof ModelError) return error;
  if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
    return new ModelError('GENERATION_TIMEOUT', 'The answer took too long and was stopped.', true, {
      cause: error,
    });
  }
  return new ModelError('LLM_UNAVAILABLE', 'The language model could not be reached.', true, {
    cause: error,
  });
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        reject(toModelError(signal.reason));
      },
      { once: true },
    );
  });
}
