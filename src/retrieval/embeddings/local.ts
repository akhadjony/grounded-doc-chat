import { env, pipeline, type FeatureExtractionPipeline } from '@huggingface/transformers';
import type { Logger } from '../../logger.js';
import type { Embedder } from './embedder.js';

interface ModelProfile {
  pooling: 'cls' | 'mean';
  queryPrefix: string;
  documentPrefix: string;
}

// Each embedding family was trained with its own pooling and instruction prefixes; using the
// wrong ones silently degrades retrieval.
const PROFILES: { pattern: RegExp; profile: ModelProfile }[] = [
  {
    pattern: /bge-.*-en/i,
    profile: {
      pooling: 'cls',
      queryPrefix: 'Represent this sentence for searching relevant passages: ',
      documentPrefix: '',
    },
  },
  { pattern: /e5-/i, profile: { pooling: 'mean', queryPrefix: 'query: ', documentPrefix: 'passage: ' } },
  { pattern: /.*/, profile: { pooling: 'mean', queryPrefix: '', documentPrefix: '' } },
];

/**
 * Runs a small ONNX embedding model in-process (default: bge-small-en-v1.5, 384 dimensions,
 * int8-quantized, ~34 MB). The Docker image ships the weights, so no network is needed at runtime.
 */
export class LocalEmbedder implements Embedder {
  private extractor: Promise<FeatureExtractionPipeline> | null = null;
  private readonly profile: ModelProfile;

  constructor(
    readonly model: string,
    private readonly cacheDir: string,
    private readonly logger: Logger,
  ) {
    this.profile = PROFILES.find((p) => p.pattern.test(model))!.profile;
  }

  async warmUp(): Promise<void> {
    await this.load();
  }

  async embedDocuments(texts: string[]): Promise<number[][]> {
    if (texts.length === 0) return [];
    const extractor = await this.load();
    const output = await extractor(
      texts.map((t) => this.profile.documentPrefix + t),
      { pooling: this.profile.pooling, normalize: true },
    );
    return output.tolist() as number[][];
  }

  async embedQuery(text: string): Promise<number[]> {
    const extractor = await this.load();
    const output = await extractor([this.profile.queryPrefix + text], {
      pooling: this.profile.pooling,
      normalize: true,
    });
    return (output.tolist() as number[][])[0]!;
  }

  private load(): Promise<FeatureExtractionPipeline> {
    if (!this.extractor) {
      const started = Date.now();
      env.cacheDir = this.cacheDir;
      this.extractor = pipeline('feature-extraction', this.model, { dtype: 'q8' }).then(
        (extractor) => {
          this.logger.info({ model: this.model, ms: Date.now() - started }, 'embedding model loaded');
          return extractor;
        },
        (error: unknown) => {
          this.extractor = null; // allow a later retry (e.g. the network came back)
          throw error;
        },
      );
    }
    return this.extractor;
  }
}
