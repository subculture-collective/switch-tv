-- +goose Up
-- The account owner's date of birth, for age limits. Null for accounts made before it was
-- asked; they are prompted once on the account page. Never returned by any API.
ALTER TABLE users ADD COLUMN birth_date date;

-- +goose Down
ALTER TABLE users DROP COLUMN birth_date;
