-- +goose Up
-- Reports from viewers about a channel or a past broadcast (control/report),
-- kept for moderators. A target is a type and an id, so reports of other
-- things, such as clips, use the same table: for a channel the id is its
-- lower-case name, for a past broadcast "<stream>/<recording>".
CREATE TABLE reports (
    id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    reporter_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
    target_type text NOT NULL,
    target_id   text NOT NULL,
    reason      text NOT NULL,
    note        text NOT NULL DEFAULT '',
    status      text NOT NULL DEFAULT 'open',
    created_at  timestamptz NOT NULL DEFAULT now()
);

-- A viewer's second report of the same thing while the first is open adds
-- nothing for moderators.
CREATE UNIQUE INDEX reports_open_key ON reports (reporter_id, target_type, target_id) WHERE status = 'open';
CREATE INDEX reports_open_by_time ON reports (created_at DESC) WHERE status = 'open';

-- +goose Down
DROP TABLE reports;
