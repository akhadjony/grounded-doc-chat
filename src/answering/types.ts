import type { MatchType, TokenUsage } from '../db/messages.repo.js';

/** A retrieved chunk as shown to the model, labelled "Passage {index}". */
export interface Passage {
  /** 1-based label used in prompts and citations. */
  index: number;
  chunkId: string;
  content: string;
  /** Offsets of the passage inside the document's canonical text. */
  start: number;
  end: number;
  sectionPath: string[];
  pageStart: number | null;
  pageEnd: number | null;
}

/**
 * What a ChatModel adapter emits while generating. A `citation` refers to the text emitted before
 * it, so adapters emit citations after the text they support.
 */
export type ModelEvent =
  | { type: 'text'; text: string }
  | {
      type: 'citation';
      passageIndex: number;
      quote: string;
      /** Exact span inside the passage, when the provider returns one (Claude native citations). */
      span?: { start: number; end: number };
    }
  | { type: 'done'; model: string; usage: TokenUsage | null; stopReason: string | null };

/** A quote that passed verification: `quote === documentContent.slice(start, end)`. */
export interface VerifiedCitation {
  marker: number;
  quote: string;
  start: number;
  end: number;
  chunkId: string | null;
  sectionPath: string[];
  pageStart: number | null;
  pageEnd: number | null;
  matchType: MatchType;
}

/** What the client receives while an answer is being produced. */
export type AnswerEvent = { type: 'delta'; text: string } | { type: 'citation'; citation: VerifiedCitation };
