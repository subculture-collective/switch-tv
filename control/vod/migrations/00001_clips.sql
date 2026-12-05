-- +goose Up
-- Clips of recordings (control/vod). A clip copies no media: renditions holds
-- each rendition's parts, the recorded segments or byte ranges of them that it
-- plays, as JSON. When the recording is deleted, gone_at is set and the clip
-- answers 410; the row is deleted 30 days later.
CREATE TABLE clips (
    id          text PRIMARY KEY,
    user_id     uuid NOT NULL REFERENCES users ON DELETE CASCADE,
    broadcast   text NOT NULL,
    recording   text NOT NULL,
    -- Capture time of the first frame; null without a clock.
    started_at  timestamptz,
    duration_ms integer NOT NULL,
    renditions  jsonb NOT NULL,
    created_at  timestamptz NOT NULL DEFAULT now(),
    checked_at  timestamptz NOT NULL DEFAULT now(),
    gone_at     timestamptz
);

CREATE INDEX clips_checked_at ON clips (checked_at) WHERE gone_at IS NULL;

-- +goose Down
DROP TABLE clips;
