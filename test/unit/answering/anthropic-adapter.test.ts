import Anthropic from '@anthropic-ai/sdk';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AnthropicChatModel,
  toCitationEvent,
  type AnthropicClient,
} from '../../../src/answering/llm/anthropic.js';
import { citableUnits } from '../../../src/answering/citable-units.js';
import { AnswerComposer } from '../../../src/answering/composer.js';
import type { ModelEvent } from '../../../src/answering/types.js';
import { DOCUMENT, passages } from './fixtures.js';

const P1 = passages()[0]!;
// Passage 1 is sent as two citable blocks: "Tidal routes attention." and this sentence.
const QUOTE = 'The model was trained on 8 NVIDIA A100 GPUs for 36 hours, using the AdamW optimizer.';
const QUOTE_START = P1.content.indexOf(QUOTE);

/**
 * The event sequence of a streamed Claude response with adaptive thinking (display omitted) and a
 * cited text block, in the shape documented for the Messages API streaming format.
 */
const RECORDED_EVENTS = [
  {
    type: 'message_start',
    message: {
      id: 'msg_1',
      model: 'claude-opus-5-5',
      content: [],
      usage: { input_tokens: 900, output_tokens: 1 },
    },
  },
  { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig' } },
  { type: 'content_block_stop', index: 0 },
  { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Tidal was ' } },
  { type: 'content_block_stop', index: 1 },
  { type: 'content_block_start', index: 2, content_block: { type: 'text', text: '', citations: [] } },
  {
    type: 'content_block_delta',
    index: 2,
    delta: {
      type: 'citations_delta',
      citation: {
        type: 'content_block_location',
        cited_text: QUOTE,
        document_index: 0,
        document_title: 'Passage 1 · Section 1 · page 1',
        start_block_index: 1,
        end_block_index: 2,
        file_id: null,
      },
    },
  },
  {
    type: 'content_block_delta',
    index: 2,
    delta: { type: 'text_delta', text: 'trained on 8 GPUs for 36 hours' },
  },
  { type: 'content_block_stop', index: 2 },
  { type: 'content_block_start', index: 3, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 3, delta: { type: 'text_delta', text: '.' } },
  { type: 'content_block_stop', index: 3 },
  { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 31 } },
  { type: 'message_stop' },
];

function fakeClient(options: { stopReason?: string; streamError?: Error } = {}) {
  const calls: Record<string, unknown>[] = [];
  const client = {
    beta: {
      messages: {
        stream(params: Record<string, unknown>) {
          calls.push(params);
          if (options.streamError) throw options.streamError;
          return {
            async *[Symbol.asyncIterator]() {
              yield* RECORDED_EVENTS;
            },
            finalMessage: () =>
              Promise.resolve({
                model: 'claude-opus-5-5',
                stop_reason: options.stopReason ?? 'end_turn',
                usage: { input_tokens: 900, output_tokens: 31, cache_read_input_tokens: 0 },
              }),
          };
        },
        create(params: Record<string, unknown>) {
          calls.push(params);
          return Promise.resolve({
            content: [{ type: 'text', text: ' tidal training hardware ' }],
            stop_reason: 'end_turn',
          });
        },
      },
    },
  };
  return { client: client as unknown as AnthropicClient, calls };
}

const settings = { model: 'claude-opus-5-5', effort: 'low' as const, fallbacks: true, maxTokens: 16_000 };
const request = {
  documentTitle: 'Tidal',
  question: 'What hardware was used?',
  history: [
    { role: 'user' as const, content: 'What is Tidal?' },
    { role: 'assistant' as const, content: 'Tidal routes attention[^1].' },
  ],
  passages: passages(),
  signal: new AbortController().signal,
};

async function collect(stream: AsyncIterable<ModelEvent>): Promise<ModelEvent[]> {
  const events: ModelEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

describe('AnthropicChatModel', () => {
  const savedKey = process.env.ANTHROPIC_API_KEY;
  afterEach(() => {
    if (savedKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = savedKey;
  });

  it('maps native citations to citation events emitted after the cited block', async () => {
    const { client } = fakeClient();
    const events = await collect(new AnthropicChatModel(settings, client).streamAnswer(request));
    expect(events).toEqual([
      { type: 'text', text: 'Tidal was ' },
      { type: 'text', text: 'trained on 8 GPUs for 36 hours' },
      {
        type: 'citation',
        passageIndex: 1,
        quote: QUOTE,
        span: { start: QUOTE_START, end: QUOTE_START + QUOTE.length },
      },
      { type: 'text', text: '.' },
      {
        type: 'done',
        model: 'claude-opus-5-5',
        stopReason: 'end_turn',
        usage: { inputTokens: 900, outputTokens: 31 },
      },
    ]);

    // End to end with the composer: the marker follows the cited text, the quote is exact.
    const composer = new AnswerComposer(passages());
    for (const event of events) composer.push(event);
    composer.finish();
    const answer = composer.result();
    expect(answer.content).toBe('Tidal was trained on 8 GPUs for 36 hours[^1].');
    expect(DOCUMENT.slice(answer.citations[0]!.start, answer.citations[0]!.end)).toBe(QUOTE);
    expect(answer.citations[0]!.matchType).toBe('exact');
  });

  it('sends passages as citable documents, history without markers, effort and fallbacks', async () => {
    const { client, calls } = fakeClient();
    await collect(new AnthropicChatModel(settings, client).streamAnswer(request));
    const params = calls[0] as {
      model: string;
      system: string;
      output_config: unknown;
      thinking: unknown;
      betas: string[];
      fallbacks: string;
      messages: { role: string; content: unknown }[];
    };
    expect(params).toMatchObject({
      model: 'claude-opus-5-5',
      output_config: { effort: 'low' },
      thinking: { type: 'adaptive' },
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
    });
    expect(params.system).toContain('titled "Tidal"');
    expect(params.messages[1]).toEqual({ role: 'assistant', content: 'Tidal routes attention.' });
    const last = params.messages[2]!.content as { type: string; title?: string; citations?: unknown }[];
    expect(last.slice(0, 3)).toMatchObject([
      {
        type: 'document',
        title: 'Passage 1 · Section 1 · page 1',
        citations: { enabled: true },
        // Our citable units as blocks, so citations are exactly a sentence (or table row).
        source: {
          type: 'content',
          content: [
            { type: 'text', text: 'Tidal routes attention.' },
            { type: 'text', text: QUOTE },
          ],
        },
      },
      { type: 'document', title: 'Passage 2 · Section 2 · page 2' },
      { type: 'document' },
    ]);
    expect(last.at(-1)).toEqual({ type: 'text', text: 'Question: What hardware was used?' });
  });

  it('omits the fallback beta when disabled', async () => {
    const { client, calls } = fakeClient();
    await collect(new AnthropicChatModel({ ...settings, fallbacks: false }, client).streamAnswer(request));
    expect(calls[0]).not.toHaveProperty('betas');
    expect(calls[0]).not.toHaveProperty('fallbacks');
  });

  it('turns a refusal into a non-retryable error', async () => {
    const { client } = fakeClient({ stopReason: 'refusal' });
    await expect(
      collect(new AnthropicChatModel(settings, client).streamAnswer(request)),
    ).rejects.toMatchObject({
      code: 'LLM_REFUSED',
      retryable: false,
    });
  });

  it.each([
    [new Anthropic.RateLimitError(429, undefined, 'slow down', new Headers()), 'LLM_RATE_LIMITED', true],
    [new Anthropic.AuthenticationError(401, undefined, 'bad key', new Headers()), 'LLM_AUTH', false],
    [new Anthropic.InternalServerError(529, undefined, 'overloaded', new Headers()), 'LLM_UNAVAILABLE', true],
    [new Anthropic.BadRequestError(400, undefined, 'too long', new Headers()), 'LLM_BAD_REQUEST', false],
    [new Anthropic.APIConnectionError({ message: 'socket hang up' }), 'LLM_UNAVAILABLE', true],
  ])('maps SDK errors to stable codes (%#)', async (error, code, retryable) => {
    const { client } = fakeClient({ streamError: error });
    await expect(
      collect(new AnthropicChatModel(settings, client).streamAnswer(request)),
    ).rejects.toMatchObject({
      code,
      retryable,
    });
  });

  it('explains a missing API key instead of failing obscurely', async () => {
    delete process.env.ANTHROPIC_API_KEY;
    await expect(collect(new AnthropicChatModel(settings).streamAnswer(request))).rejects.toMatchObject({
      code: 'LLM_AUTH',
      message: expect.stringContaining('ANTHROPIC_API_KEY') as unknown,
    });
  });

  it('returns trimmed text from a short completion', async () => {
    const { client, calls } = fakeClient();
    const text = await new AnthropicChatModel(settings, client).complete({
      system: 's',
      prompt: 'p',
      maxTokens: 100,
      signal: new AbortController().signal,
    });
    expect(text).toBe('tidal training hardware');
    expect(calls[0]).toMatchObject({ output_config: { effort: 'low' }, max_tokens: 100 });
  });
});

describe('toCitationEvent', () => {
  const all = passages();
  const units = all.map((p) => citableUnits(p));
  const block = (start: number, end: number, document_index = 0) =>
    ({
      type: 'content_block_location',
      cited_text: 'ignored: the quote is taken from the passage',
      document_index,
      document_title: null,
      start_block_index: start,
      end_block_index: end,
      file_id: null,
    }) as const;

  it('maps a range of blocks to one exact span, keeping the whitespace between them', () => {
    const event = toCitationEvent(block(0, 2), all, units);
    expect(event).toEqual({
      type: 'citation',
      passageIndex: 1,
      quote: P1.content,
      span: { start: 0, end: P1.content.length },
    });
  });

  it('turns an out-of-range citation into a quote-less one that the composer drops', () => {
    expect(toCitationEvent(block(5, 6), all, units)).toEqual({
      type: 'citation',
      passageIndex: 1,
      quote: '',
    });
    expect(toCitationEvent(block(0, 1, 9), all, units)).toEqual({
      type: 'citation',
      passageIndex: 10,
      quote: '',
    });
  });

  it('still understands character spans', () => {
    const event = toCitationEvent(
      {
        type: 'char_location',
        cited_text: 'Tidal routes attention.',
        document_index: 0,
        document_title: null,
        start_char_index: 0,
        end_char_index: 23,
        file_id: null,
      },
      all,
      units,
    );
    expect(event).toMatchObject({ passageIndex: 1, span: { start: 0, end: 23 } });
  });
});
