import type { Embedder } from './embedder.js';

/**
 * Any server that implements the OpenAI embeddings API: OpenAI itself, Ollama (/v1/embeddings),
 * vLLM, LM Studio, and most hosted gateways.
 */
export class OpenAiCompatibleEmbedder implements Embedder {
  constructor(
    readonly model: string,
    private readonly baseUrl: string,
    private readonly apiKey: string | undefined,
    private readonly timeoutMs = 60_000,
    private readonly fetchFn: typeof fetch = fetch,
  ) {}

  async embedDocuments(texts: string[]): Promise<number[][]> {
    if (texts.length === 0) return [];
    const response = await this.fetchFn(`${this.baseUrl.replace(/\/$/, '')}/embeddings`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {}),
      },
      body: JSON.stringify({ model: this.model, input: texts }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!response.ok) {
      const detail = (await response.text().catch(() => '')).slice(0, 300);
      throw new Error(`Embedding request failed with HTTP ${response.status}: ${detail}`);
    }
    const body = (await response.json()) as { data?: { index: number; embedding: number[] }[] };
    if (!Array.isArray(body.data) || body.data.length !== texts.length) {
      throw new Error('Embedding response did not contain one vector per input');
    }
    return [...body.data].sort((a, b) => a.index - b.index).map((d) => d.embedding);
  }

  async embedQuery(text: string): Promise<number[]> {
    const [vector] = await this.embedDocuments([text]);
    return vector!;
  }
}
