-- +goose Up
-- Authenticator-app (TOTP) two-factor. secret is the TOTP key sealed with AES-256-GCM under
-- TWO_FACTOR_KEY and bound to the user id; it is never stored in plain text. enabled_at is NULL
-- while enrolment waits for a confirming code. last_step is the newest TOTP time step accepted,
-- so one code cannot be used twice.
CREATE TABLE two_factor (
    user_id    uuid PRIMARY KEY REFERENCES users ON DELETE CASCADE,
    secret     bytea NOT NULL,
    enabled_at timestamptz,
    last_step  bigint NOT NULL DEFAULT 0,
    created_at timestamptz NOT NULL DEFAULT now()
);

-- Single-use backup codes. Only a SHA-256 of the user id and the code is stored; a used code
-- is deleted.
CREATE TABLE two_factor_backup_codes (
    user_id   uuid NOT NULL REFERENCES users ON DELETE CASCADE,
    code_hash bytea NOT NULL,
    PRIMARY KEY (user_id, code_hash)
);

-- The step between a correct password and the second factor. It is not a session: it only
-- lets its holder try a code. Tokens are random; only their SHA-256 is stored.
CREATE TABLE two_factor_challenges (
    token_hash bytea PRIMARY KEY,
    user_id    uuid NOT NULL REFERENCES users ON DELETE CASCADE,
    attempts   int NOT NULL DEFAULT 0,
    expires_at timestamptz NOT NULL
);
CREATE INDEX two_factor_challenges_user ON two_factor_challenges (user_id);

-- +goose Down
DROP TABLE two_factor_challenges;
DROP TABLE two_factor_backup_codes;
DROP TABLE two_factor;
