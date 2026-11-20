import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../../src/config.js';

describe('loadConfig', () => {
  it('provides working defaults for local development', () => {
    const config = loadConfig({});
    expect(config.llm.provider).toBe('anthropic');
    expect(config.llm.anthropic.model).toBe('claude-opus-5-5');
    expect(config.embeddings.provider).toBe('local');
    expect(config.embeddings.model).toBe('Xenova/bge-small-en-v1.5');
    expect(config.retrieval.topK).toBe(8);
  });

  it('derives the embedding model default from the provider', () => {
    expect(loadConfig({ EMBEDDINGS_PROVIDER: 'openai' }).embeddings.model).toBe('text-embedding-3-small');
    expect(loadConfig({ EMBEDDINGS_PROVIDER: 'fake' }).embeddings.model).toBe('fake-hash-v1');
  });

  it('reuses the OpenAI-compatible endpoint and key for embeddings unless overridden', () => {
    const config = loadConfig({ OPENAI_BASE_URL: 'http://ollama:11434/v1', OPENAI_API_KEY: 'k' });
    expect(config.embeddings.openai).toEqual({ baseUrl: 'http://ollama:11434/v1', apiKey: 'k' });
  });

  it('treats empty strings as unset', () => {
    expect(loadConfig({ LLM_PROVIDER: '', OPENAI_API_KEY: '  ' }).llm).toMatchObject({
      provider: 'anthropic',
      openai: { apiKey: undefined },
    });
  });

  it('reports every invalid value at once', () => {
    let error: unknown;
    try {
      loadConfig({ PORT: 'eighty', LLM_PROVIDER: 'gpt', ANTHROPIC_FALLBACKS: 'maybe' });
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as ConfigError).problems).toHaveLength(3);
  });

  it('rejects inconsistent chunking settings', () => {
    expect(() => loadConfig({ CHUNK_TARGET_CHARS: '1000', CHUNK_MAX_CHARS: '500' })).toThrow(
      /CHUNK_MAX_CHARS/,
    );
    expect(() => loadConfig({ CHUNK_OVERLAP_CHARS: '1100' })).toThrow(/CHUNK_OVERLAP_CHARS/);
  });
});
