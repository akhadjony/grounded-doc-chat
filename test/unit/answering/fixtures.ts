import type { Passage } from '../../../src/answering/types.js';

/** A small document with typography that models tend to "fix" when quoting. */
export const DOCUMENT = [
  'Tidal routes attention. The model was trained on 8 NVIDIA A100 GPUs for 36 hours, using the AdamW optimizer.',
  'Routing costs 𝒪(n · n/256) dot products, which is negligible. We ﬁne-tune every layer.',
  'On LongQA-Bench, Tidal “uses 63% less” peak memory — a large saving — than dense attention.',
  'This sentence is outside of every passage.',
].join('\n\n');

/** Passages 1-3 cover the first three paragraphs; the last paragraph is not retrieved. */
export function passages(): Passage[] {
  const paragraphs = DOCUMENT.split('\n\n').slice(0, 3);
  let offset = 0;
  return paragraphs.map((content, i) => {
    const start = DOCUMENT.indexOf(content, offset);
    offset = start + content.length;
    return {
      index: i + 1,
      chunkId: `chunk-${i + 1}`,
      content,
      start,
      end: start + content.length,
      sectionPath: [`Section ${i + 1}`],
      pageStart: i + 1,
      pageEnd: i + 1,
    };
  });
}
