-- +goose Up
-- Whether the viewer wants the in-app bell to announce this channel going live. On by default,
-- so a new follow notifies; the viewer can turn it off per channel.
ALTER TABLE follows ADD COLUMN notify boolean NOT NULL DEFAULT true;

-- +goose Down
ALTER TABLE follows DROP COLUMN notify;
