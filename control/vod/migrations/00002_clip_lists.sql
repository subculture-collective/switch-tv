-- +goose Up
-- What clip lists (GET /api/clips) filter and sort by. views counts opens of
-- the clip's page; category is the stream's category when the clip was made
-- (null until the category feature sets it); hidden_at is set by clip reports
-- (#259) and keeps the clip out of lists. All default to a visible clip.
ALTER TABLE clips
    ADD COLUMN views     integer NOT NULL DEFAULT 0,
    ADD COLUMN category  text,
    ADD COLUMN hidden_at timestamptz;

CREATE INDEX clips_broadcast_created ON clips (broadcast, created_at DESC) WHERE gone_at IS NULL AND hidden_at IS NULL;
CREATE INDEX clips_category_created ON clips (category, created_at DESC) WHERE gone_at IS NULL AND hidden_at IS NULL AND category IS NOT NULL;

-- +goose Down
DROP INDEX clips_category_created;
DROP INDEX clips_broadcast_created;
ALTER TABLE clips DROP COLUMN hidden_at, DROP COLUMN category, DROP COLUMN views;
