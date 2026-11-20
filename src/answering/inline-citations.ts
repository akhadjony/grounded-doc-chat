import type { ModelEvent } from './types.js';

const OPEN_TAG = /^<cite\s+(?:passage|p)\s*=\s*["']?(\d+)[^>]*>/i;
const CLOSE_TAG = '</cite>';
const OPEN_PREFIX = '<cite';
// Some models (gpt-oss) fall back to their training format, "【7】" or "【7†L1-L4】": a reference to
// a passage without a quote. It cannot be verified, so it becomes a quote-less citation that the
// composer drops (and counts), instead of leaking into the answer text.
const LENTICULAR_OPEN = '【';
const LENTICULAR_CLOSE = '】';
const MAX_LENTICULAR = 60;
// A model that opens a tag and never closes it must not make us hold back the answer forever.
const MAX_HELD = 4_000;

/**
 * Streaming parser for the inline citation protocol used with models that have no native
 * citations: `...claim <cite passage="3">exact words from passage 3</cite>...`.
 * Tags are removed from the visible text and turned into citation events, even when a tag arrives
 * split across many tokens. Only a possible tag is held back; plain text flows through immediately.
 */
export class InlineCitationParser {
  private buffer = '';

  push(chunk: string): ModelEvent[] {
    this.buffer += chunk;
    return this.drain(false);
  }

  /** End of stream: whatever is held back is emitted as text (an unfinished tag is not a citation). */
  flush(): ModelEvent[] {
    return this.drain(true);
  }

  private drain(final: boolean): ModelEvent[] {
    const events: ModelEvent[] = [];
    const text = (value: string) => {
      if (value) events.push({ type: 'text', text: value });
    };

    for (;;) {
      const lt = firstOf(this.buffer, '<', LENTICULAR_OPEN);
      if (lt === -1) {
        text(this.buffer);
        this.buffer = '';
        return events;
      }
      text(this.buffer.slice(0, lt));
      this.buffer = this.buffer.slice(lt);

      if (this.buffer.startsWith(LENTICULAR_OPEN)) {
        const close = this.buffer.indexOf(LENTICULAR_CLOSE);
        if (close > 0 && close <= MAX_LENTICULAR) {
          const passage = /\d+/.exec(this.buffer.slice(1, close))?.[0];
          events.push({ type: 'citation', passageIndex: passage ? Number(passage) : 0, quote: '' });
          this.buffer = this.buffer.slice(close + 1);
          continue;
        }
        if (final || close > MAX_LENTICULAR || this.buffer.length > MAX_LENTICULAR) {
          text(LENTICULAR_OPEN);
          this.buffer = this.buffer.slice(1);
          continue;
        }
        return events; // wait for the closing bracket
      }

      // Could this still become "<cite"? If not, the '<' is ordinary text.
      const head = this.buffer.slice(0, OPEN_PREFIX.length).toLowerCase();
      if (!OPEN_PREFIX.startsWith(head)) {
        text('<');
        this.buffer = this.buffer.slice(1);
        continue;
      }

      const open = OPEN_TAG.exec(this.buffer);
      const close = open ? this.buffer.toLowerCase().indexOf(CLOSE_TAG, open[0].length) : -1;
      if (open && close >= 0) {
        events.push({
          type: 'citation',
          passageIndex: Number(open[1]),
          quote: this.buffer.slice(open[0].length, close).trim(),
        });
        this.buffer = this.buffer.slice(close + CLOSE_TAG.length);
        continue;
      }

      const openTagComplete = this.buffer.includes('>');
      const malformed = openTagComplete && !open; // e.g. "<citation>" or "<cite>" without a passage
      if (final || malformed || this.buffer.length > MAX_HELD) {
        text('<');
        this.buffer = this.buffer.slice(1);
        continue;
      }
      return events; // wait for more tokens
    }
  }
}

function firstOf(text: string, a: string, b: string): number {
  const i = text.indexOf(a);
  const j = text.indexOf(b);
  if (i === -1) return j;
  if (j === -1) return i;
  return Math.min(i, j);
}
