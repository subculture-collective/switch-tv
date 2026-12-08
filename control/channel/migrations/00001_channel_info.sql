-- +goose Up
-- What a streamer says about their stream and channel (control/channel): the
-- stream's title, category, tags, language and mature flag, and the channel's
-- avatar, about text, links and panels. One row per channel, made on the first
-- save; a channel without one has none of these set. Deleted with the account.
CREATE TABLE channel_info (
    user_id    uuid PRIMARY KEY REFERENCES users ON DELETE CASCADE,
    title      text NOT NULL DEFAULT '',
    category   text NOT NULL DEFAULT '',
    tags       text[] NOT NULL DEFAULT '{}',
    -- An ISO 639 language code, or empty.
    language   text NOT NULL DEFAULT '',
    mature     boolean NOT NULL DEFAULT false,
    avatar_url text NOT NULL DEFAULT '',
    about      text NOT NULL DEFAULT '',
    -- [{"label", "url"}]
    links      jsonb NOT NULL DEFAULT '[]',
    -- [{"title", "text", "image_url", "link_url"}]
    panels     jsonb NOT NULL DEFAULT '[]',
    updated_at timestamptz NOT NULL DEFAULT now()
);

-- +goose Down
DROP TABLE channel_info;
