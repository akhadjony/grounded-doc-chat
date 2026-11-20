-- Initial schema. Migrations are append-only: never edit this file once committed.
CREATE EXTENSION IF NOT EXISTS vector;

-- Documents ------------------------------------------------------------------------------------
CREATE TABLE documents (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id              text NOT NULL,
  title                 text NOT NULL,
  filename              text,
  media_type            text NOT NULL CHECK (media_type IN ('text/plain', 'text/markdown', 'application/pdf')),
  size_bytes            integer NOT NULL CHECK (size_bytes >= 0),
  sha256                text NOT NULL,
  status                text NOT NULL DEFAULT 'queued'
                          CHECK (status IN ('queued', 'processing', 'ready', 'failed')),
  error_code            text,
  error_message         text,
  error_retryable       boolean,
  attempts              integer NOT NULL DEFAULT 0,
  -- Incremented by POST /documents/:id/retry. Part of the job id, so a retry is a new job while
  -- re-enqueueing the same run (sweeper) stays idempotent.
  ingestion_run         integer NOT NULL DEFAULT 1,
  -- Canonical extracted text. Every offset in chunks and citations refers to this string
  -- (UTF-16 code units, i.e. JavaScript string indices).
  content               text,
  char_count            integer,
  page_count            integer,
  pages                 jsonb,
  chunk_count           integer,
  embedding_model       text,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  processing_started_at timestamptz,
  ready_at              timestamptz
);

CREATE INDEX documents_owner_created_idx ON documents (owner_id, created_at DESC, id DESC);
CREATE INDEX documents_unfinished_idx ON documents (status, updated_at)
  WHERE status IN ('queued', 'processing');

-- Original bytes live apart from the document row so listing documents stays cheap.
CREATE TABLE document_sources (
  document_id uuid PRIMARY KEY REFERENCES documents (id) ON DELETE CASCADE,
  data        bytea NOT NULL
);

-- Chunks ---------------------------------------------------------------------------------------
CREATE TABLE chunks (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  document_id     uuid NOT NULL REFERENCES documents (id) ON DELETE CASCADE,
  ordinal         integer NOT NULL,
  content         text NOT NULL,
  start_offset    integer NOT NULL,
  end_offset      integer NOT NULL,
  section_path    text[] NOT NULL DEFAULT '{}',
  section_title   text NOT NULL DEFAULT '',
  page_start      integer,
  page_end        integer,
  token_estimate  integer NOT NULL,
  -- No fixed dimension: the embedding model is configurable. Search is an exact scan within one
  -- document, so no ANN index is needed (see docs/DESIGN.md §4.4).
  embedding       vector,
  embedding_model text,
  search_vector   tsvector GENERATED ALWAYS AS (
                    setweight(to_tsvector('english', content), 'A') ||
                    setweight(to_tsvector('english', section_title), 'B')
                  ) STORED,
  CONSTRAINT chunks_offsets_valid CHECK (start_offset >= 0 AND end_offset > start_offset),
  CONSTRAINT chunks_document_ordinal_key UNIQUE (document_id, ordinal)
);

CREATE INDEX chunks_search_idx ON chunks USING gin (search_vector);

-- Chats and messages ---------------------------------------------------------------------------
CREATE TABLE chats (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id    text NOT NULL,
  document_id uuid NOT NULL REFERENCES documents (id) ON DELETE CASCADE,
  title       text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX chats_document_idx ON chats (document_id, created_at DESC);
CREATE INDEX chats_owner_idx ON chats (owner_id, created_at DESC);

CREATE TABLE messages (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  chat_id         uuid NOT NULL REFERENCES chats (id) ON DELETE CASCADE,
  seq             integer NOT NULL,
  role            text NOT NULL CHECK (role IN ('user', 'assistant')),
  status          text NOT NULL CHECK (status IN ('pending', 'streaming', 'complete', 'failed')),
  content         text NOT NULL DEFAULT '',
  answer_status   text CHECK (answer_status IN ('answered', 'not_found', 'unverified')),
  error_code      text,
  error_message   text,
  error_retryable boolean,
  retrieval_query text,
  retrieval       jsonb,
  provider        text,
  model           text,
  usage           jsonb,
  dropped_quotes  integer NOT NULL DEFAULT 0,
  -- Incremented by POST /messages/:id/retry; versions the job id and the event stream key.
  generation      integer NOT NULL DEFAULT 1,
  created_at      timestamptz NOT NULL DEFAULT now(),
  started_at      timestamptz,
  completed_at    timestamptz,
  CONSTRAINT messages_chat_seq_key UNIQUE (chat_id, seq)
);

-- At most one answer in flight per chat, enforced by the database rather than by app code.
CREATE UNIQUE INDEX messages_one_answer_in_flight ON messages (chat_id)
  WHERE role = 'assistant' AND status IN ('pending', 'streaming');
CREATE INDEX messages_in_flight_idx ON messages (status, created_at)
  WHERE status IN ('pending', 'streaming');

CREATE TABLE citations (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  message_id   uuid NOT NULL REFERENCES messages (id) ON DELETE CASCADE,
  marker       integer NOT NULL,
  -- Chunks are replaced when a document is reprocessed; old answers keep their own copy of the
  -- quote, offsets and section, so they stay readable.
  chunk_id     uuid REFERENCES chunks (id) ON DELETE SET NULL,
  quote        text NOT NULL,
  start_offset integer NOT NULL,
  end_offset   integer NOT NULL,
  section_path text[] NOT NULL DEFAULT '{}',
  page_start   integer,
  page_end     integer,
  match_type   text NOT NULL CHECK (match_type IN ('exact', 'normalized', 'fuzzy')),
  CONSTRAINT citations_offsets_valid CHECK (start_offset >= 0 AND end_offset > start_offset),
  CONSTRAINT citations_message_marker_key UNIQUE (message_id, marker)
);

CREATE INDEX citations_message_idx ON citations (message_id, marker);
