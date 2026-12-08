-- +goose Up
-- A clip's title, which its creator may change for a day after making it (#258).
-- Empty until it is renamed; pages then say "Clip by <name>".
ALTER TABLE clips ADD COLUMN title text NOT NULL DEFAULT '';

-- +goose Down
ALTER TABLE clips DROP COLUMN title;
