import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import type { Static } from 'typebox';
import { Errors } from '../../errors.js';
import { findChat, listChatsForDocument } from '../../db/chats.repo.js';
import { findDocument } from '../../db/documents.repo.js';
import { listCitations, listMessages } from '../../db/messages.repo.js';
import { askQuestion, startChat, type ChatServiceDeps } from '../../answering/chat-service.js';
import { toChatDto, toMessageDto } from '../../dto.js';
import {
  AskBody,
  AskResponse,
  ChatDto,
  ChatList,
  ChatParams,
  ChatWithMessages,
  CreateChatBody,
  DocumentParams,
  ErrorBody,
  ErrorResponses,
} from '../schemas.js';

export const chatRoutes: FastifyPluginAsyncTypebox<ChatServiceDeps> = async (app, deps) => {
  const { pool } = deps;

  app.post(
    '/v1/documents/:documentId/chats',
    {
      schema: {
        tags: ['chats'],
        summary: 'Start a chat about a document',
        description: 'The body is optional. A chat can be created before the document is ready.',
        params: DocumentParams,
        body: { content: { 'application/json': { schema: CreateChatBody } } },
        response: { 201: ChatDto, ...ErrorResponses },
      },
    },
    async (request, reply) => {
      const body = request.body as Static<typeof CreateChatBody> | undefined;
      const chat = await startChat(deps, request.user.id, request.params.documentId, body?.title ?? null);
      return reply.code(201).header('location', `/v1/chats/${chat.id}`).send(toChatDto(chat));
    },
  );

  app.get(
    '/v1/documents/:documentId/chats',
    {
      schema: {
        tags: ['chats'],
        summary: 'List the chats about a document, newest first',
        params: DocumentParams,
        response: { 200: ChatList, ...ErrorResponses },
      },
    },
    async (request) => {
      const doc = await findDocument(pool, request.user.id, request.params.documentId);
      if (!doc) throw Errors.notFound('document');
      const chats = await listChatsForDocument(pool, request.user.id, doc.id);
      return { items: chats.map(toChatDto) };
    },
  );

  app.get(
    '/v1/chats/:chatId',
    {
      schema: {
        tags: ['chats'],
        summary: 'A chat with all its messages and citations',
        params: ChatParams,
        response: { 200: ChatWithMessages, ...ErrorResponses },
      },
    },
    async (request) => {
      const chat = await findChat(pool, request.user.id, request.params.chatId);
      if (!chat) throw Errors.notFound('chat');
      const messages = await listMessages(pool, chat.id);
      const citations = await listCitations(
        pool,
        messages.map((m) => m.id),
      );
      return { ...toChatDto(chat), messages: messages.map((m) => toMessageDto(m, citations.get(m.id))) };
    },
  );

  app.post(
    '/v1/chats/:chatId/messages',
    {
      schema: {
        tags: ['messages'],
        summary: 'Ask a question',
        description:
          'Stores the question and returns 202 with a pending assistant message. Open `streamUrl` with ' +
          'EventSource to receive the answer as it is produced, or poll `GET /v1/messages/{id}`. ' +
          'One answer at a time per chat (409 ANSWER_IN_PROGRESS).',
        params: ChatParams,
        body: AskBody,
        response: { 202: AskResponse, 503: ErrorBody, ...ErrorResponses },
      },
    },
    async (request, reply) => {
      const { user, assistant } = await askQuestion(
        deps,
        request.user.id,
        request.params.chatId,
        request.body.content,
      );
      const streamUrl = `/v1/messages/${assistant.id}/stream`;
      return reply
        .code(202)
        .header('location', `/v1/messages/${assistant.id}`)
        .send({ userMessage: toMessageDto(user), assistantMessage: toMessageDto(assistant), streamUrl });
    },
  );
};
