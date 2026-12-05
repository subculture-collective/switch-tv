-- +goose Up
-- One stream key per user. Keys are random; only their SHA-256 is stored.
-- Rotating replaces the row, so the old key stops working in the same statement.
CREATE TABLE stream_keys (
    user_id    uuid PRIMARY KEY REFERENCES users ON DELETE CASCADE,
    key_hash   bytea NOT NULL UNIQUE,
    created_at timestamptz NOT NULL DEFAULT now()
);

-- +goose Down
DROP TABLE stream_keys;
