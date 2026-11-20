/**
 * End-to-end smoke test against a running stack (docker compose up), with whatever LLM provider it
 * is configured with. Exits non-zero if any check fails.
 *
 *   npm run smoke                      # http://localhost:3000
 *   npm run smoke -- --base-url http://localhost:3000 --quiet
 */
import { parseArgs } from 'node:util';
import { ApiClient, formatAnswer, type StreamResult } from './lib/client.js';

const { values } = parseArgs({
  options: {
    'base-url': { type: 'string', default: process.env.API_URL ?? 'http://localhost:3000' },
    quiet: { type: 'boolean', default: false },
  },
});
const api = new ApiClient(values['base-url']);
const failures: string[] = [];

function check(condition: boolean, label: string, detail?: unknown): void {
  console.log(`${condition ? '  ✓' : '  ✗'} ${label}`);
  if (!condition) {
    failures.push(label);
    if (detail !== undefined) console.log(`      ${JSON.stringify(detail).slice(0, 500)}`);
  }
}

/** The grounding invariants, checked on every answer. */
function checkAnswer(result: StreamResult, documentText: string, expected: 'answered' | 'not_found'): void {
  const message = result.message;
  check(result.error === null && message !== null, 'answer completed', result.error);
  if (!message) return;
  if (!values.quiet) console.log(`\n${formatAnswer(message)}\n`);
  check(message.answerStatus === expected, `answerStatus is ${expected}`, message.answerStatus);
  check(result.streamedText === message.content, 'streamed text equals the stored answer');
  check(
    message.citations.every((c) => documentText.slice(c.start, c.end) === c.quote),
    `every quote is exact document text (${message.citations.length} citations)`,
    message.citations,
  );
  check(
    message.citations.every((c) => message.content.includes(`[^${c.marker}]`)),
    'every citation has a marker in the answer',
  );
  if (expected === 'answered') check(message.citations.length > 0, 'the answer cites the document');
  if (result.msToFirstText !== null)
    console.log(`    first text after ${result.msToFirstText} ms, done after ${result.msTotal} ms`);
}

async function main(): Promise<void> {
  console.log(`Smoke test against ${api.baseUrl}`);
  const ready = await api.request<{ status: string }>('GET', '/ready');
  check(ready.status === 200, 'API is ready (Postgres + Redis)', ready.body);

  console.log('\n1. Markdown document');
  const uploaded = await api.uploadFile('test/fixtures/sample-paper.md');
  check(uploaded.status === 'queued', 'upload accepted (202, queued)');
  const doc = await api.waitUntilProcessed(uploaded.id);
  check(doc.status === 'ready', 'document prepared in the background', doc.error);
  console.log(`    ${doc.stats?.chunks} chunks, ${doc.stats?.characters} characters`);
  const text = await api.content(doc.id);

  const chatId = await api.createChat(doc.id);
  console.log('\n2. Question with a grounded answer');
  const q1 = 'How many questions does LongQA-Bench contain, and how long are its documents?';
  console.log(`    Q: ${q1}`);
  checkAnswer(await api.ask(chatId, q1), text, 'answered');

  console.log('\n3. Follow-up in the same chat');
  const q2 = 'And how much memory does Tidal save compared to dense attention?';
  console.log(`    Q: ${q2}`);
  checkAnswer(await api.ask(chatId, q2), text, 'answered');

  console.log('\n4. Question the document cannot answer');
  const q3 = 'What is the carbon footprint of training Tidal?';
  console.log(`    Q: ${q3}`);
  checkAnswer(await api.ask(chatId, q3), text, 'not_found');

  console.log('\n5. PDF document with page numbers');
  const pdf = await api.waitUntilProcessed((await api.uploadFile('test/fixtures/sample-paper.pdf')).id);
  check(pdf.status === 'ready' && pdf.stats?.pages === 3, 'PDF prepared with 3 pages', pdf);
  const pdfText = await api.content(pdf.id);
  const pdfAnswer = await api.ask(
    await api.createChat(pdf.id),
    'What hardware was used to train the models?',
  );
  checkAnswer(pdfAnswer, pdfText, 'answered');
  check(
    (pdfAnswer.message?.citations ?? []).every((c) => c.pageStart !== null),
    'PDF citations carry page numbers',
  );

  console.log('\n6. Failure is reported, not hidden');
  const scanned = await api.waitUntilProcessed((await api.uploadFile('test/fixtures/scanned.pdf')).id);
  check(
    scanned.status === 'failed' && scanned.error?.code === 'EMPTY_DOCUMENT',
    'scanned PDF fails with EMPTY_DOCUMENT',
    scanned,
  );

  console.log(
    failures.length === 0
      ? '\nAll checks passed.'
      : `\n${failures.length} check(s) failed:\n- ${failures.join('\n- ')}`,
  );
  process.exitCode = failures.length === 0 ? 0 : 1;
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
