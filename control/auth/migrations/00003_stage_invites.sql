-- +goose Up
-- Invite links to a streamer's Stage room. Tokens are random; only their SHA-256
-- is stored. A link works for anyone who has it until it expires or the streamer
-- revokes their links.
CREATE TABLE stage_invites (
    token_hash bytea PRIMARY KEY,
    user_id    uuid NOT NULL REFERENCES users ON DELETE CASCADE,
    expires_at timestamptz NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX stage_invites_user_id ON stage_invites (user_id);

-- +goose Down
DROP TABLE stage_invites;
