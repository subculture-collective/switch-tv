-- +goose Up
-- Channel emotes (control/emote). A channel is a streamer's or admin's account;
-- its emotes are deleted with it. The image is the bucket object
-- emotes/<channel>/<file>, where file is <code>-<16 hex digits of the image's
-- SHA-256>.<png|gif|webp>.
CREATE TABLE emotes (
    user_id      uuid NOT NULL REFERENCES users ON DELETE CASCADE,
    code         text NOT NULL,
    file         text NOT NULL,
    content_type text NOT NULL,
    width        integer NOT NULL,
    height       integer NOT NULL,
    created_at   timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, code)
);

-- Codes are unique per channel whatever their case, so Kappa and kappa cannot
-- both exist.
CREATE UNIQUE INDEX emotes_code_key ON emotes (user_id, lower(code));

-- +goose Down
DROP TABLE emotes;
