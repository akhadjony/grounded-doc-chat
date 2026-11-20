import { describe, expect, it } from 'vitest';
import { AnswerComposer } from '../../../src/answering/composer.js';
import type { AnswerEvent, ModelEvent } from '../../../src/answering/types.js';
import { DOCUMENT, passages } from './fixtures.js';

const text = (t: string): ModelEvent => ({ type: 'text', text: t });
const cite = (passageIndex: number, quote: string): ModelEvent => ({ type: 'citation', passageIndex, quote });

function run(events: ModelEvent[]) {
  const composer = new AnswerComposer(passages());
  const out: AnswerEvent[] = [...events.flatMap((e) => composer.push(e)), ...composer.finish()];
  const streamed = out.flatMap((e) => (e.type === 'delta' ? [e.text] : [])).join('');
  const result = composer.result();
  // Invariants: what was streamed is what gets stored, and every quote is the document's text.
  expect(streamed).toBe(result.content);
  for (const c of result.citations) expect(DOCUMENT.slice(c.start, c.end)).toBe(c.quote);
  return { out, result };
}

describe('AnswerComposer', () => {
  it('replaces verified quotes with markers that attach to the supported text', () => {
    const { out, result } = run([
      text('Tidal was trained on 8 GPUs '),
      cite(1, 'trained on 8 NVIDIA A100 GPUs for 36 hours'),
      text('. It saves 63% of peak memory '),
      cite(3, '"uses 63% less" peak memory'),
      text('.'),
    ]);
    expect(result.content).toBe('Tidal was trained on 8 GPUs[^1]. It saves 63% of peak memory[^2].');
    expect(result.answerStatus).toBe('answered');
    expect(result.citations).toMatchObject([
      { marker: 1, chunkId: 'chunk-1', sectionPath: ['Section 1'], pageStart: 1, matchType: 'exact' },
      { marker: 2, chunkId: 'chunk-3', quote: '“uses 63% less” peak memory', matchType: 'normalized' },
    ]);
    // The citation event precedes the delta that contains its marker.
    const citationIndex = out.findIndex((e) => e.type === 'citation');
    expect(out[citationIndex + 1]).toEqual({ type: 'delta', text: '[^1]' });
  });

  it('reuses the marker of an identical quote and collapses immediate repeats', () => {
    const quote = 'trained on 8 NVIDIA A100 GPUs';
    const { result } = run([
      text('First claim '),
      cite(1, quote),
      cite(1, quote),
      text('. Second claim '),
      cite(2, quote),
      text('.'),
    ]);
    expect(result.content).toBe('First claim[^1]. Second claim[^1].');
    expect(result.citations).toHaveLength(1);
  });

  it('drops unverifiable quotes and marks an answer with none left as unverified', () => {
    const { result } = run([
      text('Tidal is the best model ever made '),
      cite(1, 'Tidal beats every model on every benchmark'),
      text('.'),
    ]);
    expect(result).toMatchObject({
      content: 'Tidal is the best model ever made.',
      answerStatus: 'unverified',
      droppedQuotes: 1,
    });
  });

  it('drops a quote-less passage reference and marks the answer unverified', () => {
    const { result } = run([
      text('It processes far fewer documents than the others'),
      cite(7, ''),
      text('.'),
    ]);
    expect(result).toMatchObject({
      content: 'It processes far fewer documents than the others.',
      answerStatus: 'unverified',
      droppedQuotes: 1,
    });
  });

  it('detects the NOT_FOUND sentinel even when split across tokens, and strips it', () => {
    const { result } = run([
      text('NOT_'),
      text('FOUND: The document does not report '),
      text('the carbon footprint.'),
    ]);
    expect(result).toMatchObject({
      answerStatus: 'not_found',
      content: 'The document does not report the carbon footprint.',
    });
  });

  it('does not hold back a normal answer for more than a few characters', () => {
    const composer = new AnswerComposer(passages());
    expect(composer.push(text('Tid'))).toEqual([]);
    expect(composer.push(text('al routes attention'))).toEqual([
      { type: 'delta', text: 'Tidal routes attention' },
    ]);
  });

  it('handles a very short answer whose citation arrives before the decision', () => {
    const { result } = run([text('Yes '), cite(1, 'Tidal routes attention.'), text('.')]);
    expect(result).toMatchObject({ content: 'Yes[^1].', answerStatus: 'answered' });
  });

  it('neutralizes footnote markers written by the model, even split across tokens', () => {
    const { result } = run([text('See the paper [^'), text('4] and [^12]. Regex [^a-z] stays.')]);
    expect(result.content).toBe('See the paper [4] and [12]. Regex [^a-z] stays.');
  });

  it('produces an empty unverified result for an empty stream', () => {
    expect(run([]).result).toMatchObject({ content: '', answerStatus: 'unverified', citations: [] });
  });
});
