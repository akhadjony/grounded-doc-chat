import { Type, type Static, type TSchema } from 'typebox';

/**
 * Response and request schemas. They drive validation, response serialization (unknown fields
 * are never leaked) and the OpenAPI document. Field names are the public contract described in
 * docs/INTEGRATION.md.
 */

export const Nullable = <T extends TSchema>(schema: T) => Type.Union([schema, Type.Null()]);

const Uuid = Type.String({ format: 'uuid' });
const Timestamp = Type.String({ format: 'date-time' });

export const ErrorBody = Type.Object(
  {
    error: Type.Object({
      code: Type.String({ description: 'Stable machine-readable code, e.g. DOCUMENT_NOT_READY' }),
      message: Type.String({ description: 'Human-readable explanation' }),
      details: Type.Optional(Type.Unknown()),
    }),
  },
  { description: 'Every error response uses this envelope.' },
);

export const ErrorResponses = {
  400: ErrorBody,
  401: ErrorBody,
  404: ErrorBody,
  409: ErrorBody,
} as const;

// Documents ----------------------------------------------------------------------------------------

export const DocumentStatus = Type.Union(
  [Type.Literal('queued'), Type.Literal('processing'), Type.Literal('ready'), Type.Literal('failed')],
  { description: 'queued -> processing -> ready | failed' },
);

export const DocumentDto = Type.Object({
  id: Uuid,
  title: Type.String(),
  filename: Nullable(Type.String()),
  mediaType: Type.Union([
    Type.Literal('text/markdown'),
    Type.Literal('text/plain'),
    Type.Literal('application/pdf'),
  ]),
  sizeBytes: Type.Integer(),
  sha256: Type.String(),
  status: DocumentStatus,
  error: Nullable(
    Type.Object({
      code: Type.String({
        description: 'e.g. EMPTY_DOCUMENT, INVALID_ENCODING, PDF_ENCRYPTED, EMBEDDING_FAILED',
      }),
      message: Type.String(),
      retryable: Type.Boolean({ description: 'true when POST /v1/documents/{id}/retry may succeed' }),
    }),
  ),
  attempts: Type.Integer({ description: 'Processing attempts of the current run' }),
  stats: Nullable(
    Type.Object({
      characters: Type.Integer(),
      pages: Nullable(Type.Integer()),
      chunks: Type.Integer(),
    }),
  ),
  embeddingModel: Nullable(Type.String()),
  createdAt: Timestamp,
  updatedAt: Timestamp,
  readyAt: Nullable(Timestamp),
});
export type DocumentDto = Static<typeof DocumentDto>;

export const DocumentList = Type.Object({
  items: Type.Array(DocumentDto),
  nextCursor: Nullable(Type.String({ description: 'Pass as ?cursor= to get the next page' })),
});

export const CreateDocumentJson = Type.Object(
  {
    content: Type.String({ description: 'Document text (Markdown or plain text)', maxLength: 50_000_000 }),
    title: Type.Optional(Type.String({ maxLength: 300 })),
    mediaType: Type.Optional(
      Type.Union([Type.Literal('text/markdown'), Type.Literal('text/plain')], { default: 'text/markdown' }),
    ),
    filename: Type.Optional(Type.String({ maxLength: 255 })),
  },
  { additionalProperties: false },
);

export const PageSpanDto = Type.Object({
  page: Type.Integer({ minimum: 1 }),
  start: Type.Integer({ minimum: 0 }),
  end: Type.Integer({ minimum: 0 }),
});

export const DocumentContentDto = Type.Object({
  documentId: Uuid,
  text: Type.String({
    description: 'Canonical text. Citation and chunk offsets are UTF-16 indices into this string.',
  }),
  pages: Nullable(Type.Array(PageSpanDto, { description: 'PDF only: character range of each page' })),
});

export const ChunkDto = Type.Object({
  id: Uuid,
  ordinal: Type.Integer(),
  start: Type.Integer(),
  end: Type.Integer(),
  section: Type.Array(Type.String()),
  pageStart: Nullable(Type.Integer()),
  pageEnd: Nullable(Type.Integer()),
  tokenEstimate: Type.Integer(),
  text: Type.String(),
});

export const ChunkList = Type.Object({ items: Type.Array(ChunkDto) });

export const DocumentParams = Type.Object({ documentId: Uuid });
export const Pagination = Type.Object({
  limit: Type.Integer({ minimum: 1, maximum: 100, default: 20 }),
  cursor: Type.Optional(Type.String({ maxLength: 200 })),
});
export const OffsetPagination = Type.Object({
  limit: Type.Integer({ minimum: 1, maximum: 500, default: 100 }),
  offset: Type.Integer({ minimum: 0, default: 0 }),
});

// Chats and messages -------------------------------------------------------------------------------

export const CitationDto = Type.Object({
  marker: Type.Integer({ minimum: 1, description: 'Shown in the answer text as [^marker]' }),
  quote: Type.String({
    description: 'Exact document text: equals text.slice(start, end) of GET /v1/documents/{id}/content',
  }),
  start: Type.Integer({ minimum: 0, description: 'UTF-16 offset into the canonical document text' }),
  end: Type.Integer({ minimum: 0 }),
  chunkId: Nullable(Uuid),
  section: Type.Array(Type.String(), {
    description: 'Heading breadcrumb, e.g. ["4 Experiments", "4.1 Data"]',
  }),
  pageStart: Nullable(Type.Integer()),
  pageEnd: Nullable(Type.Integer()),
  matchType: Type.Union([Type.Literal('exact'), Type.Literal('normalized'), Type.Literal('fuzzy')], {
    description:
      'How the quote was located: exact substring, after folding case/quotes/whitespace, or strict fuzzy',
  }),
});
export type CitationDto = Static<typeof CitationDto>;

export const MessageDto = Type.Object({
  id: Uuid,
  chatId: Uuid,
  role: Type.Union([Type.Literal('user'), Type.Literal('assistant')]),
  status: Type.Union(
    [Type.Literal('pending'), Type.Literal('streaming'), Type.Literal('complete'), Type.Literal('failed')],
    { description: 'User messages are always complete' },
  ),
  content: Type.String({ description: 'Markdown. Assistant answers contain [^n] citation markers' }),
  answerStatus: Nullable(
    Type.Union([Type.Literal('answered'), Type.Literal('not_found'), Type.Literal('unverified')], {
      description:
        'answered: grounded with verified quotes; not_found: the document does not answer the question; unverified: no quote could be verified',
    }),
  ),
  citations: Type.Array(CitationDto),
  error: Nullable(Type.Object({ code: Type.String(), message: Type.String(), retryable: Type.Boolean() })),
  meta: Nullable(
    Type.Object({
      provider: Nullable(Type.String()),
      model: Nullable(Type.String()),
      retrievalQuery: Nullable(Type.String({ description: 'Search query used (follow-ups are rewritten)' })),
      droppedQuotes: Type.Integer({ description: 'Quotes the model produced that could not be verified' }),
      usage: Nullable(
        Type.Object({
          inputTokens: Type.Integer(),
          outputTokens: Type.Integer(),
          cacheReadInputTokens: Type.Optional(Type.Integer()),
        }),
      ),
    }),
  ),
  createdAt: Timestamp,
  completedAt: Nullable(Timestamp),
});
export type MessageDto = Static<typeof MessageDto>;

export const ChatDto = Type.Object({
  id: Uuid,
  documentId: Uuid,
  title: Nullable(Type.String()),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type ChatDto = Static<typeof ChatDto>;

export const ChatWithMessages = Type.Object({ ...ChatDto.properties, messages: Type.Array(MessageDto) });
export const ChatList = Type.Object({ items: Type.Array(ChatDto) });

export const CreateChatBody = Type.Object(
  { title: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })) },
  { additionalProperties: false },
);
export const AskBody = Type.Object(
  { content: Type.String({ minLength: 1, maxLength: 100_000, description: 'The question' }) },
  { additionalProperties: false },
);
export const AskResponse = Type.Object({
  userMessage: MessageDto,
  assistantMessage: MessageDto,
  streamUrl: Type.String({
    description: 'Open with EventSource (GET) to receive the answer as it is produced',
  }),
});
export const RetryAnswerResponse = Type.Object({ assistantMessage: MessageDto, streamUrl: Type.String() });

export const ChatParams = Type.Object({ chatId: Uuid });
export const MessageParams = Type.Object({ messageId: Uuid });
