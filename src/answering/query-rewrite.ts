import type { QueryRewriteMode } from '../config.js';
import type { Logger } from '../logger.js';
import { stripMarkers, type ChatModel, type ConversationTurn } from './llm/chat-model.js';
import { REWRITE_SYSTEM_PROMPT, rewritePrompt } from './prompt.js';

export interface SearchQuery {
  query: string;
  method: 'question' | 'llm' | 'heuristic';
}

/**
 * Follow-ups like "and how does it compare to the baseline?" retrieve nothing useful on their own.
 * With history, the model rewrites the question into a standalone query (short, low effort, with a
 * timeout); if that fails, the previous question is prepended, which keeps the topic words.
 */
export async function buildSearchQuery(
  deps: { chatModel: ChatModel; logger: Logger },
  options: { mode: QueryRewriteMode; timeoutMs: number },
  question: string,
  history: ConversationTurn[],
): Promise<SearchQuery> {
  if (history.length === 0 || options.mode === 'off') return { query: question, method: 'question' };
  if (options.mode === 'heuristic') return { query: heuristicQuery(question, history), method: 'heuristic' };

  try {
    const text = await deps.chatModel.complete({
      system: REWRITE_SYSTEM_PROMPT,
      prompt: rewritePrompt(
        history.map((t) => ({ role: t.role, content: stripMarkers(t.content) })),
        question,
      ),
      maxTokens: 2_000,
      signal: AbortSignal.timeout(options.timeoutMs),
    });
    const query = cleanQuery(text);
    if (query) return { query, method: 'llm' };
  } catch (error) {
    deps.logger.warn({ err: error }, 'query rewrite failed; using heuristic');
  }
  return { query: heuristicQuery(question, history), method: 'heuristic' };
}

export function heuristicQuery(question: string, history: ConversationTurn[]): string {
  const previous = [...history].reverse().find((t) => t.role === 'user')?.content ?? '';
  return `${previous} ${question}`.trim();
}

function cleanQuery(text: string): string {
  const firstLine = text.split('\n').find((l) => l.trim()) ?? '';
  return firstLine
    .replace(/^(standalone )?(search )?query:\s*/i, '')
    .replace(/^["'“]|["'”]$/g, '')
    .trim()
    .slice(0, 300);
}
