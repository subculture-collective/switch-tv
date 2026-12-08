-- +goose Up
-- What the account page shows for each sign-in. id is opaque and safe to send to the browser
-- (the token and its hash are not). device is a coarse label such as "Firefox on Linux", never
-- the full User-Agent or an address. last_used_at is refreshed at most every few minutes.
ALTER TABLE sessions
    ADD COLUMN id           uuid NOT NULL DEFAULT gen_random_uuid(),
    ADD COLUMN device       text NOT NULL DEFAULT '',
    ADD COLUMN last_used_at timestamptz NOT NULL DEFAULT now();
CREATE UNIQUE INDEX sessions_id_key ON sessions (id);

-- +goose Down
DROP INDEX sessions_id_key;
ALTER TABLE sessions DROP COLUMN id, DROP COLUMN device, DROP COLUMN last_used_at;
