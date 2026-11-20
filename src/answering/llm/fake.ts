import { sentenceSpans } from '../../ingestion/sentences.js';
import { NOT_FOUND_SENTINEL } from '../composer.js';
import type { ModelEvent, Passage } from '../types.js';
import type { AnswerRequest, ChatModel, CompletionRequest } from './chat-model.js';

const STOPWORDS = new Set(
  'a about an and are as at be by can could did do does for from had has have how i in is it its many much of on or paper that the their them they this to was were what when where which who why with would you document authors'.split(
    ' ',
  ),
);

/**
 * Deterministic extractive "model" for tests and offline demos (LLM_PROVIDER=fake). It answers
 * with the passage sentences that share the most content words with the question, cites them,
 * and says NOT_FOUND when nothing overlaps enough. It exercises the full pipeline (streaming,
 * citations, verification, not-found) without a network call. It does not understand anything.
 */
export class FakeChatModel implements ChatModel {
  readonly provider = 'fake' as const;
  readonly model = 'fake-extractive-v1';

  constructor(private readonly options: { tokenDelayMs?: number } = {}) {}

  async *streamAnswer(request: AnswerRequest): AsyncIterable<ModelEvent> {
    // Like a model reading the conversation: a short follow-up ("and how many documents?") is
    // understood together with the previous question.
    const previous = [...request.history].reverse().find((t) => t.role === 'user')?.content ?? '';
    const question =
      contentWords(request.question).size < 3 ? `${previous} ${request.question}` : request.question;
    const best = bestSentences(question, request.passages);
    if (best.length === 0) {
      yield* this.words(
        `${NOT_FOUND_SENTINEL} The document does not appear to cover this question.`,
        request.signal,
      );
    } else {
      yield* this.words('According to the document, ', request.signal);
      for (const [i, sentence] of best.entries()) {
        yield* this.words(i === 0 ? sentence.text : ` ${sentence.text}`, request.signal);
        yield { type: 'citation', passageIndex: sentence.passage.index, quote: sentence.text };
      }
    }
    yield {
      type: 'done',
      model: this.model,
      usage: { inputTokens: 0, outputTokens: 0 },
      stopReason: 'end_turn',
    };
  }

  complete(request: CompletionRequest): Promise<string> {
    // A follow-up rewrite: the last line of the prompt holds the latest message.
    const latest = /Latest message: (.*)/.exec(request.prompt)?.[1] ?? '';
    return Promise.resolve(latest.trim());
  }

  private async *words(text: string, signal: AbortSignal): AsyncIterable<ModelEvent> {
    for (const piece of text.match(/\S+\s*|\s+/g) ?? []) {
      if (signal.aborted) return;
      if (this.options.tokenDelayMs) await new Promise((r) => setTimeout(r, this.options.tokenDelayMs));
      yield { type: 'text', text: piece };
    }
  }
}

function contentWords(text: string): Set<string> {
  const words = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  return new Set(
    words.filter((w) => !STOPWORDS.has(w) && w.length > 1).map((w) => w.replace(/(ing|ed|es|s)$/, '')),
  );
}

function bestSentences(question: string, passages: Passage[]): { text: string; passage: Passage }[] {
  const wanted = contentWords(question);
  if (wanted.size === 0) return [];
  const scored: { text: string; passage: Passage; overlap: number }[] = [];
  for (const passage of passages) {
    for (const span of sentenceSpans(passage.content)) {
      const text = passage.content.slice(span.start, span.end);
      if (text.startsWith('#') || text.split(/\s+/).length < 4) continue; // skip headings and fragments
      const words = contentWords(text);
      const overlap = [...wanted].filter((w) => words.has(w)).length;
      scored.push({ text, passage, overlap });
    }
  }
  const needed = Math.max(2, Math.ceil(wanted.size * 0.5));
  return scored
    .filter((s) => s.overlap >= needed)
    .sort((a, b) => b.overlap - a.overlap)
    .slice(0, 2)
    .map(({ text, passage }) => ({ text, passage }));
}
