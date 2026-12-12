-- Semantic index for room messages, and personal access tokens for external agents.
--
-- pgvector is optional. Where the extension cannot be created (a Postgres build without it) this migration
-- still succeeds and the semantic features stay off: keyword search, and everything else, is unaffected.
-- To enable them later, install pgvector and run the statements inside the second block by hand.

DO $$
BEGIN
    CREATE EXTENSION IF NOT EXISTS vector;
EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'pgvector is not available (%); semantic search stays off', SQLERRM;
END $$;

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'vector') THEN
        -- One vector per distinct text, not per message. Chat repeats itself ("ok", "thanks", pasted lines):
        -- storing a vector per message would embed the same text again and again, and an approximate index
        -- full of identical vectors stops finding anything else. The key is the md5 of the message text.
        EXECUTE $ddl$
            CREATE TABLE embedding_texts (
                content_hash CHAR(32)     PRIMARY KEY,
                embedding    vector(384)  NOT NULL,
                model        VARCHAR(100) NOT NULL,
                created_at   TIMESTAMPTZ  NOT NULL DEFAULT now()
            )
        $ddl$;
        -- Approximate nearest neighbour by cosine distance, used when a search spans too many messages to rank exactly.
        EXECUTE 'CREATE INDEX embedding_texts_hnsw_idx ON embedding_texts USING hnsw (embedding vector_cosine_ops)';

        -- Which text each room message currently has. chatroom_id is copied here so that the room filter of a
        -- search needs no join to messages. Only rooms: direct messages are end-to-end encrypted and never embedded.
        EXECUTE $ddl$
            CREATE TABLE message_embeddings (
                message_id   BIGINT      PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
                chatroom_id  UUID        NOT NULL REFERENCES chatrooms(id) ON DELETE CASCADE,
                content_hash CHAR(32)    NOT NULL,
                embedded_at  TIMESTAMPTZ NOT NULL DEFAULT now()
            )
        $ddl$;
        EXECUTE 'CREATE INDEX message_embeddings_room_idx ON message_embeddings (chatroom_id)';
        EXECUTE 'CREATE INDEX message_embeddings_hash_idx ON message_embeddings (content_hash)';
    END IF;
END $$;

-- Where the rolling re-check of already-embedded messages has got to (one row).
CREATE TABLE ai_index_state (
    id          SMALLINT    PRIMARY KEY DEFAULT 1 CHECK (id = 1),
    scrub_after BIGINT      NOT NULL DEFAULT 0,
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
INSERT INTO ai_index_state (id) VALUES (1);

-- Tokens an external agent presents to the tool endpoint. Only a SHA-256 digest is stored; the secret is shown
-- once, at creation. They are accepted by that endpoint alone and carry read-only scope.
CREATE TABLE personal_access_tokens (
    id           UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id      UUID         NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name         VARCHAR(60)  NOT NULL,
    token_hash   CHAR(64)     NOT NULL UNIQUE,
    scopes       VARCHAR(200) NOT NULL DEFAULT 'mcp:read',
    created_at   TIMESTAMPTZ  NOT NULL DEFAULT now(),
    last_used_at TIMESTAMPTZ,
    expires_at   TIMESTAMPTZ  NOT NULL
);
CREATE INDEX personal_access_tokens_user_idx ON personal_access_tokens (user_id);
