// The rename control on a clip's page. The page shows it only to the clip's creator, within the
// 24 hours controld allows; controld checks both again.

import { type FormEvent, useState } from "react";
import { type Clip, clipTitle, MAX_TITLE, renameClip } from "../clips.ts";

export function ClipRename({ clip, onRenamed }: { clip: Clip; onRenamed: (clip: Clip) => void }) {
  // undefined while the form is closed.
  const [title, setTitle] = useState<string | undefined>();
  const [status, setStatus] = useState("");

  async function save(event: FormEvent): Promise<void> {
    event.preventDefault();
    try {
      const renamed = await renameClip(clip.id, title ?? "");
      setTitle(undefined);
      setStatus("");
      onRenamed({ ...clip, ...renamed });
    } catch (error) {
      setStatus((error as Error).message);
    }
  }

  if (title === undefined) {
    return (
      <p>
        <button id="clip-rename" type="button" onClick={() => setTitle(clip.title ?? "")}>
          Rename
        </button>
      </p>
    );
  }
  return (
    <form className="clip-rename" onSubmit={save}>
      <label>
        Title
        <input
          value={title}
          maxLength={MAX_TITLE}
          placeholder={clipTitle(clip)}
          onChange={(event) => setTitle(event.target.value)}
        />
      </label>{" "}
      <button type="submit" disabled={title.trim() === ""}>
        Save
      </button>{" "}
      <button type="button" onClick={() => setTitle(undefined)}>
        Cancel
      </button>
      <output>{status}</output>
    </form>
  );
}
