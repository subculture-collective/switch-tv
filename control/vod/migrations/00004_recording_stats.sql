-- +goose Up
-- What the videos tab (#261) shows beside a recording. views counts plays of a
-- finished recording; category is the stream's category when the list first saw
-- the recording (null if the streamer had set none). A recording has no row
-- until then, which reads as no views and no category.
CREATE TABLE recording_stats (
    broadcast text NOT NULL,
    recording text NOT NULL,
    views     integer NOT NULL DEFAULT 0,
    category  text,
    PRIMARY KEY (broadcast, recording)
);

-- +goose Down
DROP TABLE recording_stats;
