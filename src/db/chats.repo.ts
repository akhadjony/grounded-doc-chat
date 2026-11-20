import type { Queryable } from './pool.js';

export interface ChatRow {
  id: string;
  owner_id: string;
  document_id: string;
  title: string | null;
  created_at: Date;
  updated_at: Date;
}

const COLUMNS = 'id, owner_id, document_id, title, created_at, updated_at';

export async function createChat(
  db: Queryable,
  chat: { ownerId: string; documentId: string; title: string | null },
): Promise<ChatRow> {
  const { rows } = await db.query<ChatRow>(
    `INSERT INTO chats (owner_id, document_id, title) VALUES ($1, $2, $3) RETURNING ${COLUMNS}`,
    [chat.ownerId, chat.documentId, chat.title],
  );
  return rows[0]!;
}

export async function findChat(db: Queryable, ownerId: string, chatId: string): Promise<ChatRow | null> {
  const { rows } = await db.query<ChatRow>(`SELECT ${COLUMNS} FROM chats WHERE id = $1 AND owner_id = $2`, [
    chatId,
    ownerId,
  ]);
  return rows[0] ?? null;
}

/** Row lock that serializes concurrent sends to the same chat (seq allocation). */
export async function lockChat(db: Queryable, ownerId: string, chatId: string): Promise<ChatRow | null> {
  const { rows } = await db.query<ChatRow>(
    `SELECT ${COLUMNS} FROM chats WHERE id = $1 AND owner_id = $2 FOR UPDATE`,
    [chatId, ownerId],
  );
  return rows[0] ?? null;
}

export async function listChatsForDocument(
  db: Queryable,
  ownerId: string,
  documentId: string,
): Promise<ChatRow[]> {
  const { rows } = await db.query<ChatRow>(
    `SELECT ${COLUMNS} FROM chats WHERE document_id = $1 AND owner_id = $2 ORDER BY created_at DESC, id DESC`,
    [documentId, ownerId],
  );
  return rows;
}

export async function touchChat(db: Queryable, chatId: string, title?: string): Promise<void> {
  await db.query('UPDATE chats SET updated_at = now(), title = COALESCE(title, $2) WHERE id = $1', [
    chatId,
    title ?? null,
  ]);
}
