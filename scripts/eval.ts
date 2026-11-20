/**
 * Evaluation on a labelled question set (eval/dataset.json). Two parts:
 *
 * 1. Retrieval (default; deterministic, no LLM): ingests the sample paper with the configured
 *    embedder (default: local bge-small) into DATABASE_URL and compares lexical, vector and hybrid
 *    retrieval: hit@1, hit@3, hit@k and MRR of the chunk that contains each question's evidence.
 * 2. Answers (--answers; needs the running stack): asks every question through the HTTP API with
 *    whatever model the stack is configured with, and measures answer-status accuracy, whether
 *    the evidence was cited, quote validity, dropped quotes and latency.
 *
 *   npm run eval                       # retrieval only
 *   npm run eval -- --answers          # + answers via http://localhost:3000
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { loadConfig } from '../src/config.js';
import { createLogger } from '../src/logger.js';
import { createPool, withTransaction } from '../src/db/pool.js';
import { deleteDocument, findDocument, insertDocument } from '../src/db/documents.repo.js';
import { ingestDocument } from '../src/ingestion/pipeline.js';
import { createEmbedder } from '../src/retrieval/embeddings/embedder.js';
import { retrievePassages, type RetrievalStrategy } from '../src/retrieval/retriever.js';
import { ApiClient, type StreamResult } from './lib/client.js';

interface Dataset {
  document: string;
  questions: { id: string; kind: 'lexical' | 'paraphrase'; question: string; evidence: string }[];
  unanswerable: { id: string; question: string }[];
  conversations: { id: string; turns: string[]; evidence: string }[];
}

const { values } = parseArgs({
  options: {
    answers: { type: 'boolean', default: false },
    'skip-retrieval': { type: 'boolean', default: false },
    'base-url': { type: 'string', default: process.env.API_URL ?? 'http://localhost:3000' },
  },
});
const dataset = JSON.parse(readFileSync('eval/dataset.json', 'utf8')) as Dataset;
const results: Record<string, unknown> = { at: new Date().toISOString() };

const pct = (n: number, d: number) => (d === 0 ? 'n/a' : `${((100 * n) / d).toFixed(0)}%`);
const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.floor((s.length - 1) / 2)]! : 0;
};

async function evaluateRetrieval(): Promise<void> {
  const config = loadConfig({ ...process.env, LOG_LEVEL: 'warn' });
  const logger = createLogger(config);
  const pool = createPool(config.databaseUrl, 2);
  const embedder = createEmbedder(config.embeddings, logger);
  const data = readFileSync(dataset.document);
  const owner = 'eval';

  const created = await withTransaction(pool, (tx) =>
    insertDocument(
      tx,
      {
        ownerId: owner,
        title: 'Tidal: Adaptive Sparse Attention for Long-Document Question Answering',
        filename: dataset.document,
        mediaType: 'text/markdown',
        sizeBytes: data.length,
        sha256: createHash('sha256').update(data).digest('hex'),
      },
      data,
    ),
  );
  try {
    await ingestDocument({ pool, embedder, config, logger }, { documentId: created.id, run: 1 });
    const doc = (await findDocument(pool, owner, created.id))!;
    console.log(
      `Retrieval on "${dataset.document}": ${doc.chunk_count} chunks, top-k ${config.retrieval.topK}, embedder ${embedder?.model ?? 'none'}\n`,
    );

    const cases = [
      ...dataset.questions.map((q) => ({
        id: q.id,
        kind: q.kind,
        query: q.question,
        evidence: q.evidence,
      })),
      // Follow-ups are evaluated with the heuristic rewrite here; the LLM rewrite is part of --answers.
      ...dataset.conversations.map((c) => ({
        id: c.id,
        kind: 'follow-up',
        query: c.turns.join(' '),
        evidence: c.evidence,
      })),
    ];
    const table: Record<string, Record<string, string>> = {};
    const perQuestion: Record<string, Record<string, number | null>> = {};
    for (const strategy of ['lexical', 'vector', 'hybrid'] as RetrievalStrategy[]) {
      const ranks: { kind: string; rank: number | null }[] = [];
      for (const c of cases) {
        const { passages } = await retrievePassages({ pool, embedder, logger }, config.retrieval, {
          documentId: doc.id,
          documentEmbeddingModel: doc.embedding_model,
          query: c.query,
          strategy,
        });
        const hits = passages.filter((p) => p.chunk.content.includes(c.evidence)).map((p) => p.rank);
        const rank = hits.length ? Math.min(...hits) : null;
        ranks.push({ kind: c.kind, rank });
        (perQuestion[c.id] ??= {})[strategy] = rank;
      }
      const summarize = (subset: typeof ranks) => ({
        n: String(subset.length),
        'hit@1': pct(subset.filter((r) => r.rank === 1).length, subset.length),
        'hit@3': pct(subset.filter((r) => r.rank !== null && r.rank <= 3).length, subset.length),
        [`hit@${config.retrieval.topK}`]: pct(subset.filter((r) => r.rank !== null).length, subset.length),
        MRR: (subset.reduce((s, r) => s + (r.rank ? 1 / r.rank : 0), 0) / subset.length).toFixed(3),
      });
      table[`${strategy} (all)`] = summarize(ranks);
      table[`${strategy} (paraphrase)`] = summarize(ranks.filter((r) => r.kind === 'paraphrase'));
    }
    console.table(table);
    console.log('Rank of the evidence chunk per question (null = not retrieved):');
    console.table(perQuestion);
    results.retrieval = {
      embedder: embedder?.model ?? null,
      topK: config.retrieval.topK,
      summary: table,
      perQuestion,
    };
  } finally {
    await deleteDocument(pool, owner, created.id);
    await pool.end();
  }
}

async function evaluateAnswers(): Promise<void> {
  const api = new ApiClient(values['base-url']);
  const doc = await api.waitUntilProcessed((await api.uploadFile(dataset.document)).id);
  if (doc.status !== 'ready') throw new Error(`document failed: ${JSON.stringify(doc.error)}`);
  const text = await api.content(doc.id);
  console.log(`\nAnswers via ${api.baseUrl} (document ${doc.id})`);

  const occurrences = (needle: string) => {
    const spans: [number, number][] = [];
    for (let at = text.indexOf(needle); at >= 0; at = text.indexOf(needle, at + 1))
      spans.push([at, at + needle.length]);
    return spans;
  };
  const citesEvidence = (result: StreamResult, evidence: string) =>
    (result.message?.citations ?? []).some((c) =>
      occurrences(evidence).some(([s, e]) => c.start < e && c.end > s),
    );

  const rows: Record<string, unknown>[] = [];
  const record = (id: string, kind: string, expected: string, result: StreamResult, evidence?: string) => {
    const message = result.message;
    const citations = message?.citations ?? [];
    rows.push({
      id,
      kind,
      expected,
      status: message?.answerStatus ?? result.error?.code ?? 'none',
      statusOk: message?.answerStatus === expected,
      evidenceCited: evidence ? citesEvidence(result, evidence) : null,
      citations: citations.length,
      validQuotes: citations.every((c) => text.slice(c.start, c.end) === c.quote),
      droppedQuotes: message?.meta?.droppedQuotes ?? 0,
      quotes: citations.map((c) => c.quote),
      firstTextMs: result.msToFirstText,
      totalMs: result.msTotal,
      model: message?.meta?.model ?? null,
    });
    process.stdout.write(message?.answerStatus === expected ? '.' : 'x');
  };

  for (const q of dataset.questions) {
    record(q.id, q.kind, 'answered', await api.ask(await api.createChat(doc.id), q.question), q.evidence);
  }
  for (const u of dataset.unanswerable) {
    record(u.id, 'unanswerable', 'not_found', await api.ask(await api.createChat(doc.id), u.question));
  }
  for (const c of dataset.conversations) {
    const chatId = await api.createChat(doc.id);
    let last: StreamResult | null = null;
    for (const turn of c.turns) last = await api.ask(chatId, turn);
    record(c.id, 'follow-up', 'answered', last!, c.evidence);
  }
  console.log('\n');
  console.table(rows.map(({ model: _model, quotes: _quotes, ...row }) => row));

  const answerable = rows.filter((r) => r.expected === 'answered');
  const unanswerable = rows.filter((r) => r.expected === 'not_found');
  const firstText = rows.map((r) => r.firstTextMs as number | null).filter((v): v is number => v !== null);
  const allQuotes = rows.flatMap((r) => r.quotes as string[]);
  const headings = new Set(
    text
      .split('\n')
      .filter((l) => /^#{1,6}\s/.test(l))
      .map((l) => l.replace(/^#+\s*/, '').trim()),
  );
  const hasHeadingLine = (quote: string) =>
    quote.split('\n').some((line) => /^#{1,6}\s/.test(line.trim()) || headings.has(line.trim()));
  const summary = {
    model: rows.find((r) => r.model)?.model ?? null,
    'answered when answerable': pct(answerable.filter((r) => r.statusOk).length, answerable.length),
    'evidence cited when answerable': pct(
      answerable.filter((r) => r.evidenceCited).length,
      answerable.length,
    ),
    'not_found when unanswerable': pct(unanswerable.filter((r) => r.statusOk).length, unanswerable.length),
    'answers with only valid quotes': pct(rows.filter((r) => r.validQuotes).length, rows.length),
    'citations (total)': rows.reduce((s, r) => s + (r.citations as number), 0),
    'dropped quotes (total)': rows.reduce((s, r) => s + (r.droppedQuotes as number), 0),
    // Quote quality: a quote should be the evidence, not a heading line or a whole table.
    'median quote length (chars)': median(allQuotes.map((q) => q.length)),
    'quotes containing a heading line': pct(allQuotes.filter(hasHeadingLine).length, allQuotes.length),
    'median ms to first text': median(firstText),
    'median ms total': median(rows.map((r) => r.totalMs as number)),
  };
  console.table(summary);
  results.answers = { summary, rows };
}

async function main(): Promise<void> {
  if (!values['skip-retrieval']) await evaluateRetrieval();
  if (values.answers) await evaluateAnswers();
  mkdirSync('eval/results', { recursive: true });
  const file = `eval/results/${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
  writeFileSync(file, `${JSON.stringify(results, null, 2)}\n`);
  console.log(`\nSaved ${file}`);
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
