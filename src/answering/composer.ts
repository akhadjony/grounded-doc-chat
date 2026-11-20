import type { AnswerStatus } from '../db/messages.repo.js';
import type { AnswerEvent, ModelEvent, Passage, VerifiedCitation } from './types.js';
import { verifyQuote } from './verify-quote.js';

/** The model starts its reply with this when the passages don't answer the question. */
export const NOT_FOUND_SENTINEL = 'NOT_FOUND:';
const SENTINEL_PATTERN = /^\s*NOT[_ ]FOUND\s*:?\s*/i;
const SENTINEL_DECISION_CHARS = 12;

export interface ComposedAnswer {
  content: string;
  citations: VerifiedCitation[];
  answerStatus: AnswerStatus;
  droppedQuotes: number;
}

/**
 * Turns model events into what the client sees:
 * - strips the NOT_FOUND sentinel (holding back at most a few characters) and records the status;
 * - verifies every quote against the passages and replaces it with a `[^n]` marker; identical
 *   spans share a marker; unverifiable quotes are dropped and counted;
 * - neutralizes `[^n]` written by the model itself, so markers in the answer are unambiguous.
 * The concatenation of emitted deltas is exactly `result().content`.
 */
export class AnswerComposer {
  private mode: 'detecting' | 'answer' | 'not_found' = 'detecting';
  private detectBuffer = '';
  private carry = ''; // possible start of a model-written "[^12]" split across tokens
  private pendingSpace = ''; // whitespace held so a marker can attach to the preceding word
  private content = '';
  private lastEmittedMarker: number | null = null;
  private afterCitation = false; // the previous model event was a citation (kept or dropped)
  private readonly citations: VerifiedCitation[] = [];
  private readonly markerBySpan = new Map<string, number>();
  private dropped = 0;

  constructor(private readonly passages: Passage[]) {}

  push(event: ModelEvent): AnswerEvent[] {
    const out: AnswerEvent[] = [];
    if (event.type === 'text') {
      if (this.mode === 'detecting') {
        this.detectBuffer += event.text;
        if (
          this.detectBuffer.trimStart().length < SENTINEL_DECISION_CHARS &&
          !this.detectBuffer.includes('\n')
        ) {
          return out;
        }
        this.decide(out);
      } else {
        this.appendText(event.text, out);
      }
    } else if (event.type === 'citation') {
      if (this.mode === 'detecting') this.decide(out);
      this.cite(event, out);
    }
    return out;
  }

  /** Call once the model stream has ended. */
  finish(): AnswerEvent[] {
    const out: AnswerEvent[] = [];
    if (this.mode === 'detecting') this.decide(out);
    // Trailing whitespace is dropped; a held "[^1" fragment is neutralized and kept.
    this.emitText(neutralize(this.carry), out);
    this.carry = '';
    this.pendingSpace = '';
    return out;
  }

  result(): ComposedAnswer {
    const content = this.content.trim();
    const answerStatus: AnswerStatus =
      this.mode === 'not_found' ? 'not_found' : this.citations.length > 0 ? 'answered' : 'unverified';
    return { content, citations: [...this.citations], answerStatus, droppedQuotes: this.dropped };
  }

  private decide(out: AnswerEvent[]): void {
    const buffered = this.detectBuffer;
    this.detectBuffer = '';
    const sentinel = SENTINEL_PATTERN.exec(buffered);
    if (sentinel) {
      this.mode = 'not_found';
      this.appendText(buffered.slice(sentinel[0].length), out);
    } else {
      this.mode = 'answer';
      this.appendText(buffered.trimStart(), out);
    }
  }

  private appendText(raw: string, out: AnswerEvent[]): void {
    let text = this.carry + raw;
    this.carry = '';
    // Hold back an incomplete "[^", "[^1" at the end; it may become a model-written footnote marker.
    const incomplete = /\[\^?\d*$/.exec(text);
    if (incomplete) {
      this.carry = incomplete[0];
      text = text.slice(0, incomplete.index);
    }
    text = text.replace(/\[\^(\d+)\]/g, '[$1]');
    if (!text) return;

    // Whitespace before punctuation is dropped after a citation: "claim[^1]." not "claim[^1] .", and
    // "claim." (not "claim .") when the citation was dropped.
    if (this.pendingSpace && /^[.,;:!?)\]]/.test(text) && this.afterCitation) this.pendingSpace = '';
    this.afterCitation = false;
    text = this.pendingSpace + text;
    this.pendingSpace = '';
    const trailing = /\s+$/.exec(text);
    if (trailing) {
      this.pendingSpace = trailing[0];
      text = text.slice(0, trailing.index);
    }
    this.emitText(text, out);
  }

  private cite(event: Extract<ModelEvent, { type: 'citation' }>, out: AnswerEvent[]): void {
    this.afterCitation = true;
    const match = verifyQuote(this.passages, event);
    if (!match) {
      this.dropped++;
      return;
    }
    const key = `${match.start}:${match.end}`;
    let marker = this.markerBySpan.get(key);
    if (marker === undefined) {
      marker = this.citations.length + 1;
      this.markerBySpan.set(key, marker);
      const citation: VerifiedCitation = {
        marker,
        quote: this.documentText(match.passage, match.start, match.end),
        start: match.start,
        end: match.end,
        chunkId: match.passage.chunkId,
        sectionPath: match.passage.sectionPath,
        pageStart: match.passage.pageStart,
        pageEnd: match.passage.pageEnd,
        matchType: match.matchType,
      };
      this.citations.push(citation);
      out.push({ type: 'citation', citation });
    } else if (marker === this.lastEmittedMarker) {
      return; // the same quote cited twice in a row: one marker is enough
    }
    if (this.carry) {
      // Keep stream order: held whitespace, then the held fragment, then the marker.
      this.emitText(this.pendingSpace + neutralize(this.carry), out);
      this.pendingSpace = '';
      this.carry = '';
    }
    // Otherwise the marker attaches to the preceding word; held whitespace follows it.
    this.emitText(`[^${marker}]`, out);
    this.lastEmittedMarker = marker;
  }

  private documentText(passage: Passage, start: number, end: number): string {
    return passage.content.slice(start - passage.start, end - passage.start);
  }

  private emitText(text: string, out: AnswerEvent[]): void {
    if (!text) return;
    if (!/^\[\^\d+\]$/.test(text)) this.lastEmittedMarker = null;
    this.content += text;
    out.push({ type: 'delta', text });
  }
}

/**
 * For a held fragment ("[", "[^", "[^12") that never became a complete model-written marker.
 * Complete text is handled in appendText: "[^12]" becomes "[12]", so `[^n]` in an answer always
 * means one of our markers, while "[^a-z]" in a code sample is left alone.
 */
function neutralize(fragment: string): string {
  return fragment.replace(/^\[\^/, '[');
}
