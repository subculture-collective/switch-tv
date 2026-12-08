-- +goose Up
-- The stream's title when the list or a play first saw the recording, kept
-- beside its category (00004). Null for a recording seen before this, or when
-- the streamer had set none.
ALTER TABLE recording_stats ADD COLUMN title text;

-- +goose Down
ALTER TABLE recording_stats DROP COLUMN title;
