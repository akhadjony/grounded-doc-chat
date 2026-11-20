import { describe, expect, it } from 'vitest';
import { citableUnits } from '../../../src/answering/citable-units.js';

function unitsOf(content: string, sectionPath: string[] = []): string[] {
  const units = citableUnits({ content, sectionPath });
  // Invariants: ordered, disjoint, non-empty, trimmed slices of the passage.
  units.forEach((unit, i) => {
    const text = content.slice(unit.start, unit.end);
    expect(text.length).toBeGreaterThan(0);
    expect(text).toBe(text.trim());
    if (i > 0) expect(unit.start).toBeGreaterThanOrEqual(units[i - 1]!.end);
  });
  return units.map((u) => content.slice(u.start, u.end));
}

describe('citableUnits', () => {
  it('cites sentences, never the Markdown heading lines in front of them', () => {
    const content =
      '## 4 Experimental Setup\n\n### 4.1 Datasets\n\nLongQA-Bench contains 12,400 questions. Every answer is a span.';
    expect(unitsOf(content, ['4 Experimental Setup', '4.1 Datasets'])).toEqual([
      'LongQA-Bench contains 12,400 questions.',
      'Every answer is a span.',
    ]);
  });

  it('makes every table row its own unit and skips the separator row', () => {
    const content = [
      'Table 1 summarizes accuracy.',
      '',
      '| Model | F1 |',
      '| --- | --- |',
      '| Dense attention | 61.3 |',
      '| Tidal (ours) | 65.4 |',
      '',
      'Tidal is the most accurate model.',
    ].join('\n');
    expect(unitsOf(content)).toEqual([
      'Table 1 summarizes accuracy.',
      '| Model | F1 |',
      '| Dense attention | 61.3 |',
      '| Tidal (ours) | 65.4 |',
      'Tidal is the most accurate model.',
    ]);
  });

  it('recognizes plain-text headings (PDF) from the section breadcrumb', () => {
    const content =
      '4.3 Implementation Details\nModels were trained on 8 NVIDIA A100 GPUs for 36 hours.\nWe used AdamW.';
    expect(unitsOf(content, ['4 Experimental Setup', '4.3 Implementation Details'])).toEqual([
      'Models were trained on 8 NVIDIA A100 GPUs for 36 hours.',
      'We used AdamW.',
    ]);
  });

  it('keeps sentences that wrap across lines together, and cites code by line', () => {
    const content =
      'A sentence that wraps\nacross two lines. Next one.\n\n```\ndef f(x):\n\n    return x\n```';
    expect(unitsOf(content)).toEqual([
      'A sentence that wraps\nacross two lines.',
      'Next one.',
      'def f(x):',
      'return x',
    ]);
  });

  it('falls back to the whole passage when it has nothing but headings', () => {
    expect(unitsOf('## 3 Method', ['3 Method'])).toEqual(['## 3 Method']);
  });
});
