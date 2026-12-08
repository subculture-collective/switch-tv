// A streamer's channel emotes: the images chat shows for their codes. The server checks every
// rule; the form only says what they are.

import { useCallback, useEffect, useState } from "react";
import { api } from "../account-api.ts";
import { base64Of, type Emote, emotesPath } from "../emotes.ts";
import { FormError, useAttempt } from "./useAttempt.tsx";

export function EmotesSection({ channel }: { channel: string }) {
  const [emotes, setEmotes] = useState<Emote[]>([]);
  const [error, attempt] = useAttempt();

  const load = useCallback(async () => {
    setEmotes((await api<{ emotes: Emote[] }>("GET", emotesPath(channel))).emotes);
  }, [channel]);
  useEffect(() => {
    void attempt(load);
  }, [attempt, load]);

  const add = (form: HTMLFormElement) =>
    attempt(async () => {
      const data = new FormData(form);
      const file = data.get("image");
      if (!(file instanceof File) || file.size === 0) throw new Error("choose an image file");
      await api("POST", emotesPath(channel), {
        code: String(data.get("code")),
        image: base64Of(new Uint8Array(await file.arrayBuffer())),
      });
      form.reset();
      await load();
    });

  const remove = (code: string) =>
    attempt(async () => {
      await api("DELETE", emotesPath(channel, code));
      await load();
    });

  return (
    <section className="panel" aria-labelledby="emotes-title">
      <h2 id="emotes-title">Emotes</h2>
      <p>
        Chat shows an emote's image wherever its code is typed as a word in your channel. Up to 50
        emotes: PNG, GIF or WebP, at most 256 KB and 512 by 512 pixels.
      </p>
      {emotes.length > 0 && (
        <ul className="emotes" aria-label="Your emotes">
          {emotes.map((emote) => (
            <li key={emote.code}>
              <img src={emote.url} alt={emote.code} width={emote.width} height={emote.height} />
              <span className="mono">{emote.code}</span>
              <button
                className="btn"
                type="button"
                aria-label={`Remove ${emote.code}`}
                onClick={() => remove(emote.code)}
              >
                Remove
              </button>
            </li>
          ))}
        </ul>
      )}
      <form
        className="emote-form"
        aria-label="Add an emote"
        onSubmit={(event) => {
          event.preventDefault();
          void add(event.currentTarget);
        }}
      >
        <label>
          Code{" "}
          <input
            name="code"
            required
            minLength={2}
            maxLength={25}
            pattern="[A-Za-z0-9]{2,25}"
            title="2 to 25 letters and digits"
            autoComplete="off"
          />
        </label>
        <label>
          Image <input name="image" type="file" accept="image/png,image/gif,image/webp" required />
        </label>
        <div className="actions">
          <button className="btn fill" type="submit">
            Add the emote
          </button>
        </div>
      </form>
      <FormError message={error} />
    </section>
  );
}
