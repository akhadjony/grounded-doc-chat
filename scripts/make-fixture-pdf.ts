/**
 * Generates the PDF fixtures used by tests and the smoke script:
 *   test/fixtures/sample-paper.pdf  three pages of text with numbered headings
 *   test/fixtures/scanned.pdf       one page with a drawing and no text layer (like a scan)
 * Run: npm run fixtures:pdf
 */
import { writeFileSync } from 'node:fs';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';

const PAGES: string[][] = [
  [
    '# Tidal: Adaptive Sparse Attention for Long-Document Question Answering',
    'Mira Okafor, Daniel Reyes and Lin Zhao. Northbridge Institute of Technology.',
    '# Abstract',
    'Answering questions about long documents requires models that can read tens of thousands of tokens without exhausting accelerator memory. We present Tidal, an attention mechanism that routes each query token to a small, content-dependent set of windows. On LongQA-Bench, Tidal improves answer F1 by 4.1 points over a dense-attention baseline while reducing peak memory by 63% on 64k-token inputs.',
    '# 1 Introduction',
    'Dense self-attention scales quadratically with sequence length. Existing sparse attention methods fix the attention pattern in advance. Our key observation is that the windows a token needs to attend to can be predicted cheaply from the content itself.',
  ],
  [
    '# 4 Experimental Setup',
    '# 4.1 Datasets',
    'LongQA-Bench contains 12,400 questions over 3,100 documents with an average length of 41,000 tokens. CourtDocs is a smaller benchmark of 2,050 questions about court rulings.',
    '# 4.3 Implementation Details',
    'Models were trained on 8 NVIDIA A100 GPUs for 36 hours. We used the AdamW optimizer with a learning rate of 2e-4 and a batch size of 64.',
  ],
  [
    '# 6 Limitations',
    'Tidal was evaluated only on English documents. Its advantage shrinks on short inputs: below 2,000 tokens, dense attention is just as fast and slightly more accurate. Window routing also struggles with tables.',
    '# 7 Conclusion',
    'Tidal shows that learned routing of attention windows lets a reader handle long documents accurately and efficiently.',
  ],
];

async function samplePaper(): Promise<Uint8Array> {
  const pdf = await PDFDocument.create();
  pdf.setTitle('Tidal: Adaptive Sparse Attention (fixture)');
  const regular = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);

  for (const blocks of PAGES) {
    const page = pdf.addPage([595, 842]); // A4
    let y = 790;
    for (const block of blocks) {
      const heading = block.startsWith('# ');
      const text = heading ? block.slice(2) : block;
      const font = heading ? bold : regular;
      const size = heading ? 13 : 11;
      for (const line of wrap(text, heading ? 70 : 92)) {
        page.drawText(line, { x: 56, y, size, font });
        y -= size + 5;
      }
      y -= 8;
    }
  }
  return pdf.save();
}

async function scanned(): Promise<Uint8Array> {
  const pdf = await PDFDocument.create();
  const page = pdf.addPage([595, 842]);
  page.drawRectangle({ x: 80, y: 500, width: 400, height: 200, color: rgb(0.85, 0.85, 0.85) });
  return pdf.save();
}

function wrap(text: string, width: number): string[] {
  const lines: string[] = [];
  let line = '';
  for (const word of text.split(' ')) {
    if (line && line.length + 1 + word.length > width) {
      lines.push(line);
      line = word;
    } else {
      line = line ? `${line} ${word}` : word;
    }
  }
  if (line) lines.push(line);
  return lines;
}

writeFileSync(new URL('../test/fixtures/sample-paper.pdf', import.meta.url), await samplePaper());
writeFileSync(new URL('../test/fixtures/scanned.pdf', import.meta.url), await scanned());
console.log('wrote test/fixtures/sample-paper.pdf and test/fixtures/scanned.pdf');
