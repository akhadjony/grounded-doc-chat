/**
 * Chat with a document from the terminal, through the HTTP API (a reference client for
 * docs/INTEGRATION.md, and a quick way to try the system by hand).
 *
 *   npm run chat -- path/to/paper.md          # upload, wait until ready, then chat
 *   npm run chat -- --document <documentId>   # chat about an existing document
 *
 * Commands: /new starts a new chat, /sources toggles quotes, /quit exits.
 */
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { ApiClient, formatAnswer } from './lib/client.js';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    document: { type: 'string' },
    'base-url': { type: 'string', default: process.env.API_URL ?? 'http://localhost:3000' },
  },
});
const api = new ApiClient(values['base-url']);
const dim = (s: string) => `\x1b[2m${s}\x1b[0m`;

async function main(): Promise<void> {
  let documentId = values.document;
  if (!documentId) {
    const file = positionals[0];
    if (!file) throw new Error('Usage: npm run chat -- <file.md|file.txt|file.pdf>  or  --document <id>');
    const uploaded = await api.uploadFile(file);
    process.stdout.write(`Uploaded ${uploaded.title} (${uploaded.id}). Preparing`);
    const doc = await api.waitUntilProcessed(uploaded.id, 300_000, () => process.stdout.write('.'));
    if (doc.status === 'failed')
      throw new Error(`\nProcessing failed: ${doc.error?.code}: ${doc.error?.message}`);
    console.log(
      ` ready: ${doc.stats?.chunks} chunks${doc.stats?.pages ? `, ${doc.stats.pages} pages` : ''}.`,
    );
    documentId = doc.id;
  }

  let chatId = await api.createChat(documentId);
  let showSources = true;
  console.log(dim('Ask a question. /new = new chat, /sources = toggle quotes, /quit = exit.\n'));
  const rl = createInterface({ input: process.stdin, terminal: process.stdin.isTTY });
  // Iterating lines (instead of rl.question) buffers input that arrives while an answer is
  // streaming, so piping questions in works as well as typing them.
  process.stdout.write('> ');
  for await (const line of rl) {
    const question = line.trim();
    if (question === '/quit') break;
    if (question === '/new') {
      chatId = await api.createChat(documentId);
      console.log(dim('New chat.\n'));
    } else if (question === '/sources') {
      showSources = !showSources;
    } else if (question) {
      if (!process.stdin.isTTY) console.log(question);
      // Markers arrive whole (the server emits each [^n] in one piece), so a per-delta replace is safe.
      const result = await api.ask(chatId, question, (text) =>
        process.stdout.write(text.replace(/\[\^(\d+)\]/g, '[$1]')),
      );
      process.stdout.write('\n');
      if (result.error) {
        console.log(
          `\n[error ${result.error.code}] ${result.error.message}${result.error.retryable ? ' (retryable)' : ''}\n`,
        );
      } else {
        const message = result.message!;
        if (message.answerStatus === 'not_found') console.log(dim('(the document does not answer this)'));
        if (message.answerStatus === 'unverified') console.log(dim('(warning: no quote could be verified)'));
        if (showSources && message.citations.length > 0) {
          console.log(dim(formatAnswer(message).split('\n').slice(2).join('\n')));
        }
        console.log(dim(`${(result.msTotal / 1000).toFixed(1)} s · ${message.meta?.model ?? ''}\n`));
      }
    }
    process.stdout.write('> ');
  }
  rl.close();
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
