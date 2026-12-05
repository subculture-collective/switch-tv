-- +goose Up
-- One row per QoE event a player sent (control/qoe). Rows older than
-- QOE_RETENTION are deleted every hour.
CREATE TABLE qoe_events (
    id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    received_at timestamptz NOT NULL DEFAULT now(),
    -- By the viewer's clock, which may be off.
    sent_at     timestamptz NOT NULL,
    session     text NOT NULL,
    broadcast   text NOT NULL,
    type        text NOT NULL,
    tier        text NOT NULL,
    ms          integer,
    target_ms   integer,
    reason      text,
    rung        text,
    width       integer,
    height      integer,
    bitrate     bigint,
    code        text,
    message     text,
    fatal       boolean
);

CREATE INDEX qoe_events_received_at ON qoe_events (received_at);

-- +goose Down
DROP TABLE qoe_events;
