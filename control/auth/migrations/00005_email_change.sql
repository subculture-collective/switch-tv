-- +goose Up
-- A requested email change waits here, with its new address, until the link sent
-- to that address is opened.
ALTER TABLE email_tokens ADD COLUMN new_email text;
ALTER TABLE email_tokens DROP CONSTRAINT email_tokens_purpose_check;
ALTER TABLE email_tokens ADD CONSTRAINT email_tokens_purpose_check CHECK (purpose IN ('verify', 'reset', 'email'));

-- +goose Down
DELETE FROM email_tokens WHERE purpose = 'email';
ALTER TABLE email_tokens DROP CONSTRAINT email_tokens_purpose_check;
ALTER TABLE email_tokens ADD CONSTRAINT email_tokens_purpose_check CHECK (purpose IN ('verify', 'reset'));
ALTER TABLE email_tokens DROP COLUMN new_email;
