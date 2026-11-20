/**
 * A small client for the HTTP API, shared by the smoke test, the evaluation and the CLI.
 * It doubles as a reference implementation of docs/INTEGRATION.md.
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { createParser } from 'eventsource-parser';

export interface Citation {
  marker: number;
  quote: string;
  start: number;
  end: number;
  chunkId: string | null;
  section: string[];
  pageStart: number | null;
  pageEnd: number | null;
  matchType: 'exact' | 'normalized' | 'fuzzy';
}

export interface Message {
  id: string;
  chatId: string;
  role: 'user' | 'assistant';
  status: 'pending' | 'streaming' | 'complete' | 'failed';
  content: string;
  answerStatus: 'answered' | 'not_found' | 'unverified' | null;
  citations: Citation[];
  error: { code: string; message: string; retryable: boolean } | null;
  meta: {
    provider: string | null;
    model: string | null;
    retrievalQuery: string | null;
    droppedQuotes: number;
  } | null;
}

export interface Document {
  id: string;
  title: string;
  status: 'queued' | 'processing' | 'ready' | 'failed';
  error: { code: string; message: string } | null;
  stats: { characters: number; pages: number | null; chunks: number } | null;
}

export interface StreamResult {
  message: Message | null;
  error: { code: string; message: string; retryable: boolean } | null;
  streamedText: string;
  citations: Citation[];
  eventCount: number;
  msToFirstText: number | null;
  msTotal: number;
}

export class ApiClient {
  constructor(readonly baseUrl: string) {}

  async request<T>(method: string, url: string, body?: unknown): Promise<{ status: number; body: T }> {
    const response = await fetch(this.baseUrl + url, {
      method,
      headers: body === undefined ? {} : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    return { status: response.status, body: (text ? JSON.parse(text) : null) as T };
  }

  async uploadFile(filePath: string, title?: string): Promise<Document> {
    const form = new FormData();
    const type = filePath.endsWith('.pdf')
      ? 'application/pdf'
      : filePath.endsWith('.md')
        ? 'text/markdown'
        : 'text/plain';
    form.append('file', new Blob([await readFile(filePath)], { type }), path.basename(filePath));
    if (title) form.append('title', title);
    const response = await fetch(`${this.baseUrl}/v1/documents`, { method: 'POST', body: form });
    const body = (await response.json()) as Document & { error?: { code: string; message: string } };
    if (response.status !== 202)
      throw new Error(`upload failed (${response.status}): ${JSON.stringify(body)}`);
    return body;
  }

  /** Polls until the document is ready or failed, as a frontend would (honouring Retry-After). */
  async waitUntilProcessed(
    id: string,
    timeoutMs = 180_000,
    onPoll?: (doc: Document) => void,
  ): Promise<Document> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const response = await fetch(`${this.baseUrl}/v1/documents/${id}`);
      const doc = (await response.json()) as Document;
      onPoll?.(doc);
      if (doc.status === 'ready' || doc.status === 'failed') return doc;
      if (Date.now() > deadline) throw new Error(`document ${id} still ${doc.status} after ${timeoutMs} ms`);
      const retryAfter = Number(response.headers.get('retry-after') ?? '1');
      await new Promise((r) => setTimeout(r, Math.max(250, retryAfter * 1000)));
    }
  }

  async content(id: string): Promise<string> {
    return (await this.request<{ text: string }>('GET', `/v1/documents/${id}/content`)).body.text;
  }

  async createChat(documentId: string): Promise<string> {
    const { status, body } = await this.request<{ id: string }>('POST', `/v1/documents/${documentId}/chats`);
    if (status !== 201) throw new Error(`create chat failed (${status}): ${JSON.stringify(body)}`);
    return body.id;
  }

  /** Asks a question and consumes the SSE stream until `done` or `error`. */
  async ask(chatId: string, question: string, onText?: (text: string) => void): Promise<StreamResult> {
    const started = Date.now();
    const { status, body } = await this.request<{ streamUrl: string; error?: unknown }>(
      'POST',
      `/v1/chats/${chatId}/messages`,
      { content: question },
    );
    if (status !== 202) throw new Error(`ask failed (${status}): ${JSON.stringify(body)}`);
    return this.stream(body.streamUrl, started, onText);
  }

  async stream(
    streamUrl: string,
    started = Date.now(),
    onText?: (text: string) => void,
  ): Promise<StreamResult> {
    const result: StreamResult = {
      message: null,
      error: null,
      streamedText: '',
      citations: [],
      eventCount: 0,
      msToFirstText: null,
      msTotal: 0,
    };
    const response = await fetch(this.baseUrl + streamUrl, { headers: { accept: 'text/event-stream' } });
    if (!response.ok || !response.body) throw new Error(`stream failed (${response.status})`);
    let finished = false;
    const parser = createParser({
      onEvent: (event) => {
        result.eventCount++;
        const data = JSON.parse(event.data) as Record<string, unknown>;
        if (event.event === 'delta') {
          result.msToFirstText ??= Date.now() - started;
          result.streamedText += data.text as string;
          onText?.(data.text as string);
        } else if (event.event === 'citation') {
          result.citations.push(data as unknown as Citation);
        } else if (event.event === 'done') {
          result.message = data.message as Message;
          finished = true;
        } else if (event.event === 'error') {
          result.error = data as StreamResult['error'];
          finished = true;
        }
      },
    });
    const decoder = new TextDecoder();
    for await (const chunk of response.body) {
      parser.feed(decoder.decode(chunk as Uint8Array, { stream: true }));
      if (finished) break;
    }
    result.msTotal = Date.now() - started;
    return result;
  }
}

/** Renders an answer with numbered sources, the way a UI might. */
export function formatAnswer(message: Message): string {
  const lines = [message.content.replace(/\[\^(\d+)\]/g, '[$1]')];
  if (message.citations.length > 0) lines.push('');
  for (const c of message.citations) {
    const where = [c.section.join(' > '), c.pageStart ? `p. ${c.pageStart}` : ''].filter(Boolean).join(', ');
    lines.push(`  [${c.marker}] ${where ? `(${where}) ` : ''}"${c.quote.replace(/\s+/g, ' ')}"`);
  }
  return lines.join('\n');
}
