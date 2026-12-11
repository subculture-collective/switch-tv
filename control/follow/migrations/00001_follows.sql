-- +goose Up
-- The channels a viewer follows (control/follow). A channel is its streamer's
-- account, so a follow goes with either account.
CREATE TABLE follows (
    follower_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
    channel_id  uuid NOT NULL REFERENCES users ON DELETE CASCADE,
    created_at  timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (follower_id, channel_id)
);

CREATE INDEX follows_channel_id ON follows (channel_id);

-- +goose Down
DROP TABLE follows;
