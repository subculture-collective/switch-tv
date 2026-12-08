// A streamer's stream and channel info: the title, category, tags, language and mature flag the
// watch page and the directory show, and the avatar, about text, links and panels of the watch
// page's About section. The server checks every rule; the form only says what they are.

import { useCallback, useEffect, useState } from "react";
import { api } from "../account-api.ts";
import {
  type ChannelInfo,
  infoPath,
  LANGUAGES,
  type Link,
  MAX_LINKS,
  MAX_PANELS,
  MAX_TAGS,
  type Panel,
  parseTags,
} from "../channel-info.ts";
import { FormError, useAttempt } from "./useAttempt.tsx";

// Each row of the form keeps a key of its own, so removing one leaves the others' inputs alone.
type Keyed<T> = T & { key: number };
type Form = Omit<ChannelInfo, "links" | "panels"> & {
  links: Keyed<Link>[];
  panels: Keyed<Panel>[];
};

let lastKey = 0;
const keyed = <T,>(item: T): Keyed<T> => ({ ...item, key: ++lastKey });
const unkeyed = <T,>({ key: _, ...item }: Keyed<T>) => item;

const emptyLink: Link = { label: "", url: "" };
const emptyPanel: Panel = { title: "", text: "", image_url: "", link_url: "" };

export function ChannelInfoSection({ channel }: { channel: string }) {
  const [info, setInfo] = useState<Form>();
  // The tags as typed, so commas and spaces stay while the streamer types.
  const [tags, setTags] = useState("");
  const [saved, setSaved] = useState(false);
  const [error, attempt] = useAttempt();

  const show = useCallback((loaded: ChannelInfo) => {
    setInfo({ ...loaded, links: loaded.links.map(keyed), panels: loaded.panels.map(keyed) });
    setTags(loaded.tags.join(", "));
  }, []);
  useEffect(() => {
    void attempt(async () => show(await api<ChannelInfo>("GET", infoPath(channel))));
  }, [attempt, channel, show]);

  if (!info) {
    return (
      <section className="panel" aria-labelledby="channel-info-title">
        <h2 id="channel-info-title">Stream and channel</h2>
        <FormError message={error} />
      </section>
    );
  }

  const change = (patch: Partial<Form>) => {
    setSaved(false);
    setInfo({ ...info, ...patch });
  };
  const changeLink = (index: number, patch: Partial<Link>) =>
    change({ links: info.links.map((link, i) => (i === index ? { ...link, ...patch } : link)) });
  const changePanel = (index: number, patch: Partial<Panel>) =>
    change({
      panels: info.panels.map((panel, i) => (i === index ? { ...panel, ...patch } : panel)),
    });

  const save = () =>
    attempt(async () => {
      setSaved(false);
      const body: ChannelInfo = {
        ...info,
        tags: parseTags(tags),
        links: info.links.map(unkeyed),
        panels: info.panels.map(unkeyed),
      };
      show(await api<ChannelInfo>("PUT", infoPath(channel), body));
      setSaved(true);
    });

  return (
    <section className="panel" aria-labelledby="channel-info-title">
      <h2 id="channel-info-title">Stream and channel</h2>
      <p>
        Viewers see these under the video on your watch page, and the directory lists the title,
        category and tags while you are live.
      </p>
      <form
        className="channel-info-form"
        aria-label="Stream and channel"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <label>
          Stream title
          <input
            name="title"
            maxLength={140}
            value={info.title}
            onChange={(event) => change({ title: event.currentTarget.value })}
          />
        </label>
        <label>
          Category
          <input
            name="category"
            maxLength={50}
            value={info.category}
            onChange={(event) => change({ category: event.currentTarget.value })}
          />
        </label>
        <label>
          Tags
          <input
            name="tags"
            value={tags}
            aria-describedby="channel-tags-hint"
            onChange={(event) => {
              setSaved(false);
              setTags(event.currentTarget.value);
            }}
          />
          <span id="channel-tags-hint" className="hint">
            Up to {MAX_TAGS}, separated by commas or spaces; each up to 25 letters or digits.
          </span>
        </label>
        <label>
          Language
          <select
            name="language"
            value={info.language}
            onChange={(event) => change({ language: event.currentTarget.value })}
          >
            <option value="">Not set</option>
            {/* A code saved some other way stays choosable. */}
            {info.language && !(info.language in LANGUAGES) && (
              <option value={info.language}>{info.language}</option>
            )}
            {Object.entries(LANGUAGES)
              .sort(([, a], [, b]) => a.localeCompare(b))
              .map(([code, name]) => (
                <option key={code} value={code}>
                  {name}
                </option>
              ))}
          </select>
        </label>
        <label className="check">
          <input
            name="mature"
            type="checkbox"
            checked={info.mature}
            onChange={(event) => change({ mature: event.currentTarget.checked })}
          />
          Mature: the stream is for adults
        </label>
        <label>
          Avatar image URL
          <input
            name="avatar_url"
            type="url"
            placeholder="https://"
            value={info.avatar_url}
            onChange={(event) => change({ avatar_url: event.currentTarget.value })}
          />
        </label>
        <label>
          About
          <textarea
            name="about"
            rows={4}
            maxLength={1000}
            value={info.about}
            onChange={(event) => change({ about: event.currentTarget.value })}
          />
        </label>

        <fieldset>
          <legend>Links</legend>
          {info.links.map((link, index) => (
            <div className="channel-info-row" key={link.key}>
              <label>
                Label
                <input
                  maxLength={40}
                  value={link.label}
                  onChange={(event) => changeLink(index, { label: event.currentTarget.value })}
                />
              </label>
              <label>
                URL
                <input
                  type="url"
                  placeholder="https://"
                  value={link.url}
                  onChange={(event) => changeLink(index, { url: event.currentTarget.value })}
                />
              </label>
              <button
                className="btn"
                type="button"
                aria-label={`Remove link ${index + 1}`}
                onClick={() => change({ links: info.links.filter((_, i) => i !== index) })}
              >
                Remove
              </button>
            </div>
          ))}
          {info.links.length < MAX_LINKS && (
            <button
              className="btn"
              type="button"
              onClick={() => change({ links: [...info.links, keyed(emptyLink)] })}
            >
              Add a link
            </button>
          )}
        </fieldset>

        <fieldset>
          <legend>Panels</legend>
          {info.panels.map((panel, index) => (
            <fieldset className="channel-info-panel" key={panel.key}>
              <legend>Panel {index + 1}</legend>
              <label>
                Title
                <input
                  maxLength={40}
                  value={panel.title}
                  onChange={(event) => changePanel(index, { title: event.currentTarget.value })}
                />
              </label>
              <label>
                Text
                <textarea
                  rows={3}
                  maxLength={1000}
                  value={panel.text}
                  onChange={(event) => changePanel(index, { text: event.currentTarget.value })}
                />
              </label>
              <label>
                Image URL
                <input
                  type="url"
                  placeholder="https://"
                  value={panel.image_url}
                  onChange={(event) => changePanel(index, { image_url: event.currentTarget.value })}
                />
              </label>
              <label>
                Link URL
                <input
                  type="url"
                  placeholder="https://"
                  value={panel.link_url}
                  onChange={(event) => changePanel(index, { link_url: event.currentTarget.value })}
                />
              </label>
              <div className="actions">
                <button
                  className="btn"
                  type="button"
                  aria-label={`Remove panel ${index + 1}`}
                  onClick={() => change({ panels: info.panels.filter((_, i) => i !== index) })}
                >
                  Remove
                </button>
              </div>
            </fieldset>
          ))}
          {info.panels.length < MAX_PANELS && (
            <button
              className="btn"
              type="button"
              onClick={() => change({ panels: [...info.panels, keyed(emptyPanel)] })}
            >
              Add a panel
            </button>
          )}
        </fieldset>

        <div className="actions">
          <button className="btn fill" type="submit">
            Save
          </button>
          {/* Not role="status": the page has one status line, which tests and readers look for. */}
          <span className="quiet" aria-live="polite">
            {saved && "Saved"}
          </span>
        </div>
      </form>
      <FormError message={error} />
    </section>
  );
}
