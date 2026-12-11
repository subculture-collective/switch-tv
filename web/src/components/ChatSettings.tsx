// The chat settings menu: a button for the chat header and the panel it opens, with the text
// size, timestamps, row looks, name colours, highlight words and the list of hidden users. The
// settings are stored in web/chat/settings.ts, which every chat on the page reads.
import { useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import {
  getSettings,
  parseWords,
  type ChatSettings as Settings,
  subscribeSettings,
  TEXT_SIZES,
  type TextSize,
  updateSettings,
} from "../../chat/settings.ts";
import "../styles/chat.css";

const FLAGS: { name: "timestamps" | "compact" | "striped" | "colors"; label: string }[] = [
  { name: "timestamps", label: "Show timestamps" },
  { name: "compact", label: "Compact rows" },
  { name: "striped", label: "Alternate row backgrounds" },
  { name: "colors", label: "Name colours" },
];

const SIZES: Record<TextSize, string> = { small: "Small", medium: "Medium", large: "Large" };

export function ChatSettings() {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const id = useId();

  // Escape closes the panel and gives the focus back; so does a press outside it.
  useEffect(() => {
    if (!open) return;
    const key = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setOpen(false);
      button.current?.focus();
    };
    const press = (event: PointerEvent) => {
      const inside = (element: Element | null) => element?.contains(event.target as Node);
      if (!inside(panel.current) && !inside(button.current)) setOpen(false);
    };
    document.addEventListener("keydown", key);
    document.addEventListener("pointerdown", press);
    return () => {
      document.removeEventListener("keydown", key);
      document.removeEventListener("pointerdown", press);
    };
  }, [open]);

  return (
    <>
      <button
        ref={button}
        type="button"
        className="chat-settings-button"
        aria-label="Chat settings"
        title="Chat settings"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen(!open)}
      >
        <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
          <path d="M4 7h8M18 7h2M4 17h2M12 17h8" />
          <circle cx="15" cy="7" r="2.5" />
          <circle cx="9" cy="17" r="2.5" />
        </svg>
      </button>
      {open && <SettingsPanel id={id} panel={panel} />}
    </>
  );
}

function SettingsPanel({
  id,
  panel,
}: {
  id: string;
  panel: React.RefObject<HTMLDivElement | null>;
}) {
  const settings = useSyncExternalStore(subscribeSettings, getSettings);
  const hint = useId();
  return (
    <div
      ref={panel}
      id={id}
      role="dialog"
      aria-label="Chat settings"
      className="chat-settings-panel"
    >
      <label>
        Text size
        <select
          value={settings.textSize}
          onChange={(event) => updateSettings({ textSize: event.target.value as TextSize })}
        >
          {TEXT_SIZES.map((size) => (
            <option key={size} value={size}>
              {SIZES[size]}
            </option>
          ))}
        </select>
      </label>
      {FLAGS.map(({ name, label }) => (
        <label key={name} className="chat-settings-flag">
          <input
            type="checkbox"
            checked={settings[name]}
            onChange={(event) => updateSettings({ [name]: event.target.checked })}
          />
          {label}
        </label>
      ))}
      <label>
        Highlight words
        <input
          type="text"
          aria-describedby={hint}
          autoComplete="off"
          defaultValue={settings.words.join(", ")}
          onChange={(event) => updateSettings({ words: parseWords(event.target.value) })}
        />
      </label>
      <p id={hint} className="chat-settings-hint">
        Separate words with commas. A message with one is highlighted like a mention.
      </p>
      <HiddenUsers settings={settings} />
    </div>
  );
}

/** The users whose messages the viewer hid, each with a way to show them again. */
function HiddenUsers({ settings }: { settings: Settings }) {
  const heading = useId();
  return (
    <section aria-labelledby={heading}>
      <h3 id={heading}>Hidden users</h3>
      {settings.hidden.length === 0 ? (
        <p className="chat-settings-hint">No one is hidden.</p>
      ) : (
        <ul>
          {settings.hidden.map((user) => (
            <li key={user.id} className="chat-settings-user">
              <span>{user.name}</span>
              <button
                type="button"
                aria-label={`Show messages from ${user.name} again`}
                onClick={() =>
                  updateSettings({
                    hidden: settings.hidden.filter((other) => other.id !== user.id),
                  })
                }
              >
                Show
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
