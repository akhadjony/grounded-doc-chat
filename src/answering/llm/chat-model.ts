import type { ModelEvent, Passage } from '../types.js';

export interface ConversationTurn {
  role: 'user' | 'assistant';
  content: string;
}

export interface AnswerRequest {
  documentTitle: string;
  question: string;
  /** Earlier turns, oldest first, already stripped of citation markers. */
  history: ConversationTurn[];
  passages: Passage[];
  signal: AbortSignal;
}

export interface CompletionRequest {
  system: string;
  prompt: string;
  maxTokens: number;
  signal: AbortSignal;
}

/**
 * The only thing the answer pipeline knows about language models. Adapters translate their
 * provider's stream into ModelEvents: text, citations (after the text they support) and done.
 */
export interface ChatModel {
  readonly provider: 'anthropic' | 'openai' | 'fake';
  readonly model: string;
  streamAnswer(request: AnswerRequest): AsyncIterable<ModelEvent>;
  /** A short, non-streamed completion (used to rewrite follow-up questions). */
  complete(request: CompletionRequest): Promise<string>;
}

export type ModelErrorCode =
  | 'LLM_AUTH'
  | 'LLM_RATE_LIMITED'
  | 'LLM_UNAVAILABLE'
  | 'LLM_BAD_REQUEST'
  | 'LLM_REFUSED'
  | 'GENERATION_TIMEOUT';

/** Provider failures mapped to stable codes; `retryable` tells the client whether to offer a retry. */
export class ModelError extends Error {
  constructor(
    readonly code: ModelErrorCode,
    message: string,
    readonly retryable: boolean,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'ModelError';
  }
}

/** Answers in history carry our [^n] markers; the model never sees them. */
export function stripMarkers(text: string): string {
  return text.replace(/\[\^\d+\]/g, '').replace(/[ \t]+([.,;:!?])/g, '$1');
}
