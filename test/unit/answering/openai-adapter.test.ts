import { describe, expect, it } from 'vitest';
import { OpenAiCompatibleChatModel } from '../../../src/answering/llm/openai-compatible.js';
import type { ModelEvent } from '../../../src/answering/types.js';
import { passages } from './fixtures.js';

const settings = {
  baseUrl: 'http://ollama.test/v1/',
  apiKey: 'ollama',
  model: 'gpt-oss:20b',
  maxTokens: 4_000,
  reasoningEffort: 'low',
};
const request = {
  documentTitle: 'Tidal',
  question: 'What hardware was used?',
  history: [],
  passages: passages(),
  signal: new AbortController().signal,
};

/** An SSE response body delivered in tiny pieces, like a real network would. */
function sseResponse(deltas: string[], pieceSize = 7): Response {
  const lines = [
    ...deltas.map(
      (content) => `data: ${JSON.stringify({ model: 'gpt-oss:20b', choices: [{ delta: { content } }] })}\n\n`,
    ),
    `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 812, completion_tokens: 40 } })}\n\n`,
    'data: [DONE]\n\n',
  ].join('');
  const bytes = new TextEncoder().encode(lines);
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let i = 0; i < bytes.length; i += pieceSize) controller.enqueue(bytes.slice(i, i + pieceSize));
      controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function fakeFetch(responses: (() => Response)[]) {
  const calls: { url: string; body: Record<string, unknown> }[] = [];
  const fetchFn = ((url: string, init: RequestInit) => {
    calls.push({ url, body: JSON.parse(init.body as string) as Record<string, unknown> });
    const next = responses.shift();
    if (!next) throw new Error('unexpected request');
    return Promise.resolve(next());
  }) as typeof fetch;
  return { fetchFn, calls };
}

async function collect(stream: AsyncIterable<ModelEvent>): Promise<ModelEvent[]> {
  const merged: ModelEvent[] = [];
  for await (const event of stream) {
    const last = merged.at(-1);
    if (event.type === 'text' && last?.type === 'text') last.text += event.text;
    else merged.push({ ...event });
  }
  return merged;
}

describe('OpenAiCompatibleChatModel', () => {
  it('streams text and turns inline cite tags into citations, whatever the chunking', async () => {
    const { fetchFn, calls } = fakeFetch([
      () =>
        sseResponse([
          'Tidal was trained on 8 GPUs <ci',
          'te passage="1">trained on 8 NVIDIA A100',
          ' GPUs</cite>',
          '.',
        ]),
    ]);
    const events = await collect(new OpenAiCompatibleChatModel(settings, fetchFn).streamAnswer(request));
    expect(events).toEqual([
      { type: 'text', text: 'Tidal was trained on 8 GPUs ' },
      { type: 'citation', passageIndex: 1, quote: 'trained on 8 NVIDIA A100 GPUs' },
      { type: 'text', text: '.' },
      {
        type: 'done',
        model: 'gpt-oss:20b',
        usage: { inputTokens: 812, outputTokens: 40 },
        stopReason: 'stop',
      },
    ]);

    expect(calls[0]!.url).toBe('http://ollama.test/v1/chat/completions');
    const body = calls[0]!.body as {
      messages: { role: string; content: string }[];
      reasoning_effort: string;
      stream: boolean;
    };
    expect(body).toMatchObject({ stream: true, reasoning_effort: 'low' });
    expect(body.messages[0]!.content).toContain('<cite passage="N">');
    expect(body.messages.at(-1)!.content).toContain(
      '<passage id="1" title="Passage 1 · Section 1 · page 1">',
    );
  });

  it('retries a 503 before streaming starts', async () => {
    const { fetchFn, calls } = fakeFetch([
      () => new Response('busy', { status: 503 }),
      () => sseResponse(['ok']),
    ]);
    const events = await collect(new OpenAiCompatibleChatModel(settings, fetchFn).streamAnswer(request));
    expect(calls).toHaveLength(2);
    expect(events[0]).toEqual({ type: 'text', text: 'ok' });
  });

  it('does not retry a request the server rejects, and explains it', async () => {
    const { fetchFn, calls } = fakeFetch([
      () => new Response('model "gpt-oss:20b" not found, try pulling it first', { status: 404 }),
    ]);
    await expect(
      collect(new OpenAiCompatibleChatModel(settings, fetchFn).streamAnswer(request)),
    ).rejects.toMatchObject({
      code: 'LLM_BAD_REQUEST',
      retryable: false,
      message: expect.stringContaining('try pulling it first') as unknown,
    });
    expect(calls).toHaveLength(1);
  });

  it('maps authentication failures', async () => {
    const { fetchFn } = fakeFetch([() => new Response('no', { status: 401 })]);
    await expect(
      collect(new OpenAiCompatibleChatModel(settings, fetchFn).streamAnswer(request)),
    ).rejects.toMatchObject({
      code: 'LLM_AUTH',
    });
  });
});
