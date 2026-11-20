import { describe, expect, it } from 'vitest';
import { InlineCitationParser } from '../../../src/answering/inline-citations.js';
import type { ModelEvent } from '../../../src/answering/types.js';

/** Feeds chunks, merges adjacent text events so different chunkings compare equal. */
function parse(chunks: string[]): ModelEvent[] {
  const parser = new InlineCitationParser();
  const events = [...chunks.flatMap((c) => parser.push(c)), ...parser.flush()];
  const merged: ModelEvent[] = [];
  for (const event of events) {
    const last = merged.at(-1);
    if (event.type === 'text' && last?.type === 'text') last.text += event.text;
    else merged.push({ ...event });
  }
  return merged;
}

const ANSWER =
  'Tidal was trained on 8 GPUs <cite passage="2">trained on 8 NVIDIA A100 GPUs</cite>. It saves memory.';
const EXPECTED: ModelEvent[] = [
  { type: 'text', text: 'Tidal was trained on 8 GPUs ' },
  { type: 'citation', passageIndex: 2, quote: 'trained on 8 NVIDIA A100 GPUs' },
  { type: 'text', text: '. It saves memory.' },
];

describe('InlineCitationParser', () => {
  it('turns cite tags into citation events and keeps the rest as text', () => {
    expect(parse([ANSWER])).toEqual(EXPECTED);
  });

  it('gives the same result however the stream is split', () => {
    for (let i = 1; i < ANSWER.length; i++) {
      expect(parse([ANSWER.slice(0, i), ANSWER.slice(i)])).toEqual(EXPECTED);
    }
    expect(parse([...ANSWER])).toEqual(EXPECTED); // one character at a time
  });

  it('passes through other angle brackets and HTML immediately', () => {
    // Nothing is held back: everything pushed so far is emitted (possibly as several text events).
    const parser = new InlineCitationParser();
    const emitted = parser
      .push('if a < b then ')
      .map((e) => (e.type === 'text' ? e.text : ''))
      .join('');
    expect(emitted).toBe('if a < b then ');
    expect(parse(['use <b>bold</b> and <citation>x</citation>'])).toEqual([
      { type: 'text', text: 'use <b>bold</b> and <citation>x</citation>' },
    ]);
  });

  it('accepts attribute variants', () => {
    expect(parse(["A <cite p='3'>one two three</cite>", ' B <CITE passage=4 >four five six</CITE>'])).toEqual(
      [
        { type: 'text', text: 'A ' },
        { type: 'citation', passageIndex: 3, quote: 'one two three' },
        { type: 'text', text: ' B ' },
        { type: 'citation', passageIndex: 4, quote: 'four five six' },
      ],
    );
  });

  it('turns a quote-less 【n】 reference into a citation that can be dropped, even when split', () => {
    const expected: ModelEvent[] = [
      { type: 'text', text: 'far lower than the other baselines' },
      { type: 'citation', passageIndex: 7, quote: '' },
      { type: 'text', text: '.' },
    ];
    expect(parse(['far lower than the other baselines【7】.'])).toEqual(expected);
    expect(parse(['far lower than the other bas', 'elines【7', '】.'])).toEqual(expected);
    expect(parse(['See 【3†L1-L4】 x'])).toMatchObject([
      { text: 'See ' },
      { passageIndex: 3 },
      { text: ' x' },
    ]);
    expect(parse(['an unclosed 【 bracket stays text'])).toEqual([
      { type: 'text', text: 'an unclosed 【 bracket stays text' },
    ]);
  });

  it('treats a tag without a passage, or an unclosed tag, as text', () => {
    expect(parse(['<cite>no passage</cite> ok'])).toEqual([
      { type: 'text', text: '<cite>no passage</cite> ok' },
    ]);
    expect(parse(['text <cite passage="1">never closed'])).toEqual([
      { type: 'text', text: 'text <cite passage="1">never closed' },
    ]);
  });
});
