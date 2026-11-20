import type { Queryable } from './pool.js';

export type MessageRole = 'user' | 'assistant';
export type MessageStatus = 'pending' | 'streaming' | 'complete' | 'failed';
export type AnswerStatus = 'answered' | 'not_found' | 'unverified';
export type MatchType = 'exact' | 'normalized' | 'fuzzy';

export interface RetrievalTrace {
  strategy: 'hybrid' | 'lexical' | 'vector' | 'all';
  passages: {
    chunkId: string;
    rank: number;
    score: number;
    lexicalRank: number | null;
    vectorRank: number | null;
  }[];
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens?: number;
}

export interface MessageRow {
  id: string;
  chat_id: string;
  seq: number;
  role: MessageRole;
  status: MessageStatus;
  content: string;
  answer_status: AnswerStatus | null;
  error_code: string | null;
  error_message: string | null;
  error_retryable: boolean | null;
  retrieval_query: string | null;
  retrieval: RetrievalTrace | null;
  provider: string | null;
  model: string | null;
  usage: TokenUsage | null;
  dropped_quotes: number;
  generation: number;
  created_at: Date;
  started_at: Date | null;
  completed_at: Date | null;
}

/** A message plus the chat context needed to authorize and process it. */
export interface MessageWithContext extends MessageRow {
  owner_id: string;
  document_id: string;
}

export interface CitationRow {
  id: string;
  message_id: string;
  marker: number;
  chunk_id: string | null;
  quote: string;
  start_offset: number;
  end_offset: number;
  section_path: string[];
  page_start: number | null;
  page_end: number | null;
  match_type: MatchType;
}

export interface NewCitation {
  marker: number;
  chunkId: string | null;
  quote: string;
  startOffset: number;
  endOffset: number;
  sectionPath: string[];
  pageStart: number | null;
  pageEnd: number | null;
  matchType: MatchType;
}

const COLUMNS = `m.id, m.chat_id, m.seq, m.role, m.status, m.content, m.answer_status, m.error_code,
  m.error_message, m.error_retryable, m.retrieval_query, m.retrieval, m.provider, m.model, m.usage,
  m.dropped_quotes, m.generation, m.created_at, m.started_at, m.completed_at`;

const RETURNING = COLUMNS.replaceAll('m.', '');

/**
 * Inserts the user's question and a pending assistant message. Must run inside a transaction
 * that holds the chat row lock (seq allocation). Throws a unique violation on
 * `messages_one_answer_in_flight` when the chat already has an answer in progress.
 *
 * The assistant row is inserted first because it is the one that can violate the constraint:
 * a rejected question then never leaves a dangling user message, even outside a transaction.
 */
export async function insertExchange(
  db: Queryable,
  chatId: string,
  question: string,
): Promise<{ user: MessageRow; assistant: MessageRow }> {
  const { rows: seqRows } = await db.query<{ next: number }>(
    'SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM messages WHERE chat_id = $1',
    [chatId],
  );
  const seq = seqRows[0]!.next;
  const { rows: assistants } = await db.query<MessageRow>(
    `INSERT INTO messages (chat_id, seq, role, status) VALUES ($1, $2, 'assistant', 'pending')
     RETURNING ${RETURNING}`,
    [chatId, seq + 1],
  );
  const { rows: users } = await db.query<MessageRow>(
    `INSERT INTO messages (chat_id, seq, role, status, content, completed_at)
     VALUES ($1, $2, 'user', 'complete', $3, now()) RETURNING ${RETURNING}`,
    [chatId, seq, question],
  );
  return { user: users[0]!, assistant: assistants[0]! };
}

export async function findMessage(
  db: Queryable,
  ownerId: string,
  messageId: string,
): Promise<MessageWithContext | null> {
  const { rows } = await db.query<MessageWithContext>(
    `SELECT ${COLUMNS}, c.owner_id, c.document_id
     FROM messages m JOIN chats c ON c.id = m.chat_id
     WHERE m.id = $1 AND c.owner_id = $2`,
    [messageId, ownerId],
  );
  return rows[0] ?? null;
}

export async function findMessageForWorker(
  db: Queryable,
  messageId: string,
): Promise<MessageWithContext | null> {
  const { rows } = await db.query<MessageWithContext>(
    `SELECT ${COLUMNS}, c.owner_id, c.document_id
     FROM messages m JOIN chats c ON c.id = m.chat_id
     WHERE m.id = $1`,
    [messageId],
  );
  return rows[0] ?? null;
}

export async function listMessages(db: Queryable, chatId: string): Promise<MessageRow[]> {
  const { rows } = await db.query<MessageRow>(
    `SELECT ${COLUMNS} FROM messages m WHERE m.chat_id = $1 ORDER BY m.seq`,
    [chatId],
  );
  return rows;
}

/** Completed messages before `beforeSeq`, oldest first, at most `limit`. */
export async function listHistory(
  db: Queryable,
  chatId: string,
  beforeSeq: number,
  limit: number,
): Promise<MessageRow[]> {
  if (limit <= 0) return [];
  const { rows } = await db.query<MessageRow>(
    `SELECT ${COLUMNS} FROM messages m
     WHERE m.chat_id = $1 AND m.seq < $2 AND m.status = 'complete'
     ORDER BY m.seq DESC LIMIT $3`,
    [chatId, beforeSeq, limit],
  );
  return rows.reverse();
}

/** pending → streaming for the given generation. Null if already claimed, finished or retried. */
export async function claimMessageForGeneration(
  db: Queryable,
  messageId: string,
  generation: number,
): Promise<MessageRow | null> {
  const { rows } = await db.query<MessageRow>(
    `UPDATE messages SET status = 'streaming', started_at = now()
     WHERE id = $1 AND generation = $2 AND status = 'pending'
     RETURNING ${RETURNING}`,
    [messageId, generation],
  );
  return rows[0] ?? null;
}

export interface CompletedAnswer {
  content: string;
  answerStatus: AnswerStatus;
  retrievalQuery: string;
  retrieval: RetrievalTrace;
  provider: string;
  model: string;
  usage: TokenUsage | null;
  droppedQuotes: number;
}

export async function completeMessage(
  db: Queryable,
  messageId: string,
  generation: number,
  answer: CompletedAnswer,
): Promise<MessageRow | null> {
  const { rows } = await db.query<MessageRow>(
    `UPDATE messages
     SET status = 'complete', content = $3, answer_status = $4, retrieval_query = $5, retrieval = $6,
         provider = $7, model = $8, usage = $9, dropped_quotes = $10, completed_at = now()
     WHERE id = $1 AND generation = $2 AND status = 'streaming'
     RETURNING ${RETURNING}`,
    [
      messageId,
      generation,
      answer.content,
      answer.answerStatus,
      answer.retrievalQuery,
      JSON.stringify(answer.retrieval),
      answer.provider,
      answer.model,
      answer.usage ? JSON.stringify(answer.usage) : null,
      answer.droppedQuotes,
    ],
  );
  return rows[0] ?? null;
}

export async function failMessage(
  db: Queryable,
  messageId: string,
  generation: number,
  failure: { code: string; message: string; retryable: boolean },
): Promise<MessageRow | null> {
  const { rows } = await db.query<MessageRow>(
    `UPDATE messages
     SET status = 'failed', content = '', answer_status = NULL, error_code = $3, error_message = $4,
         error_retryable = $5, completed_at = now()
     WHERE id = $1 AND generation = $2 AND status IN ('pending', 'streaming')
     RETURNING ${RETURNING}`,
    [messageId, generation, failure.code, failure.message, failure.retryable],
  );
  return rows[0] ?? null;
}

/**
 * failed → pending with a new generation, only for the latest message of the chat (regenerating
 * an older answer would change the context of every later turn).
 */
export async function resetFailedMessage(
  db: Queryable,
  ownerId: string,
  messageId: string,
): Promise<MessageRow | null> {
  const { rows } = await db.query<MessageRow>(
    `UPDATE messages m
     SET status = 'pending', generation = m.generation + 1, content = '', answer_status = NULL,
         error_code = NULL, error_message = NULL, error_retryable = NULL, retrieval_query = NULL,
         retrieval = NULL, provider = NULL, model = NULL, usage = NULL, dropped_quotes = 0,
         started_at = NULL, completed_at = NULL
     FROM chats c
     WHERE m.id = $1 AND c.id = m.chat_id AND c.owner_id = $2 AND m.role = 'assistant'
       AND m.status = 'failed'
       AND m.seq = (SELECT MAX(seq) FROM messages WHERE chat_id = m.chat_id)
     RETURNING ${COLUMNS}`,
    [messageId, ownerId],
  );
  return rows[0] ?? null;
}

/** Answers that have been pending/streaming since before `before`: their worker probably died. */
export async function findStaleAnswers(
  db: Queryable,
  options: { before: Date; limit: number },
): Promise<MessageRow[]> {
  const { rows } = await db.query<MessageRow>(
    `SELECT ${COLUMNS} FROM messages m
     WHERE m.status IN ('pending', 'streaming') AND COALESCE(m.started_at, m.created_at) < $1
     ORDER BY m.created_at LIMIT $2`,
    [options.before, options.limit],
  );
  return rows;
}

export async function insertCitations(
  db: Queryable,
  messageId: string,
  citations: NewCitation[],
): Promise<void> {
  if (citations.length === 0) return;
  const values: unknown[] = [];
  const tuples = citations.map((c, i) => {
    values.push(
      messageId,
      c.marker,
      c.chunkId,
      c.quote,
      c.startOffset,
      c.endOffset,
      c.sectionPath,
      c.pageStart,
      c.pageEnd,
      c.matchType,
    );
    const p = (n: number): string => `$${i * 10 + n}`;
    return `(${p(1)}, ${p(2)}, ${p(3)}, ${p(4)}, ${p(5)}, ${p(6)}, ${p(7)}::text[], ${p(8)}, ${p(9)}, ${p(10)})`;
  });
  await db.query(
    `INSERT INTO citations (message_id, marker, chunk_id, quote, start_offset, end_offset, section_path,
       page_start, page_end, match_type)
     VALUES ${tuples.join(', ')}`,
    values,
  );
}

export async function listCitations(
  db: Queryable,
  messageIds: string[],
): Promise<Map<string, CitationRow[]>> {
  const byMessage = new Map<string, CitationRow[]>();
  if (messageIds.length === 0) return byMessage;
  const { rows } = await db.query<CitationRow>(
    `SELECT id, message_id, marker, chunk_id, quote, start_offset, end_offset, section_path, page_start,
       page_end, match_type
     FROM citations WHERE message_id = ANY($1::uuid[]) ORDER BY message_id, marker`,
    [messageIds],
  );
  for (const row of rows) {
    const list = byMessage.get(row.message_id) ?? [];
    list.push(row);
    byMessage.set(row.message_id, list);
  }
  return byMessage;
}
