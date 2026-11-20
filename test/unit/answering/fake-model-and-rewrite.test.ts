import { describe, expect, it } from 'vitest';
import { pino } from 'pino';
import { FakeChatModel } from '../../../src/answering/llm/fake.js';
import { AnswerComposer } from '../../../src/answering/composer.js';
import { buildSearchQuery } from '../../../src/answering/query-rewrite.js';
import type { ChatModel } from '../../../src/answering/llm/chat-model.js';
import { passages } from './fixtures.js';

const logger = pino({ level: 'silent' });

async function answer(question: string) {
  const composer = new AnswerComposer(passages());
  const model = new FakeChatModel();
  for await (const event of model.streamAnswer({
    documentTitle: 'Tidal',
    question,
    history: [],
    passages: passages(),
    signal: new AbortController().signal,
  })) {
    composer.push(event);
  }
  composer.finish();
  return composer.result();
}

describe('FakeChatModel', () => {
  it('answers from the passages with verifiable quotes', async () => {
    const result = await answer('How many NVIDIA A100 GPUs was the model trained on?');
    expect(result.answerStatus).toBe('answered');
    expect(result.citations[0]?.quote).toContain('8 NVIDIA A100 GPUs');
    expect(result.content).toMatch(/^According to the document, .*\[\^1\]/);
  });

  it('says NOT_FOUND when the passages do not cover the question', async () => {
    const result = await answer('What is the carbon footprint of training?');
    expect(result).toMatchObject({ answerStatus: 'not_found', citations: [] });
  });
});

describe('buildSearchQuery', () => {
  const history = [
    { role: 'user' as const, content: 'Which baselines were compared?' },
    { role: 'assistant' as const, content: 'Dense attention and BM25[^1].' },
  ];
  const options = { mode: 'llm' as const, timeoutMs: 1_000 };

  const modelReturning = (fn: () => Promise<string>): ChatModel => ({
    provider: 'fake',
    model: 'stub',
    streamAnswer: () => (async function* () {})(),
    complete: fn,
  });

  it('uses the question as is without history', async () => {
    const result = await buildSearchQuery(
      { chatModel: new FakeChatModel(), logger },
      options,
      'What is Tidal?',
      [],
    );
    expect(result).toEqual({ query: 'What is Tidal?', method: 'question' });
  });

  it("uses the model's standalone rewrite, cleaned of labels and quotes", async () => {
    const chatModel = modelReturning(() =>
      Promise.resolve('Query: "best performing baseline in Tidal evaluation"\n'),
    );
    const result = await buildSearchQuery({ chatModel, logger }, options, 'Which one was best?', history);
    expect(result).toEqual({ query: 'best performing baseline in Tidal evaluation', method: 'llm' });
  });

  it('falls back to previous question + current question when the rewrite fails', async () => {
    const chatModel = modelReturning(() => Promise.reject(new Error('timeout')));
    const result = await buildSearchQuery({ chatModel, logger }, options, 'Which one was best?', history);
    expect(result).toEqual({
      query: 'Which baselines were compared? Which one was best?',
      method: 'heuristic',
    });
  });

  it('honours the heuristic and off modes', async () => {
    const chatModel = new FakeChatModel();
    expect(
      (await buildSearchQuery({ chatModel, logger }, { ...options, mode: 'heuristic' }, 'Q2', history))
        .method,
    ).toBe('heuristic');
    expect(await buildSearchQuery({ chatModel, logger }, { ...options, mode: 'off' }, 'Q2', history)).toEqual(
      {
        query: 'Q2',
        method: 'question',
      },
    );
  });
});
