// Copy a link, and hand it to the browser's own share sheet where there is one. The link is read
// when the viewer asks, so a player can share the moment it is at.

import { useEffect, useRef, useState } from "react";

interface Props {
  /** The link to share, read at the click. */
  url: () => string;
  /** Names the copy button. */
  label: string;
  /** Title for the native share sheet. */
  title?: string;
}

export function ShareControl({ url, label, title }: Props) {
  const [message, setMessage] = useState("");
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const say = (text: string) => {
    setMessage(text);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setMessage(""), 2000);
  };
  const copy = async () => {
    const link = url();
    try {
      await navigator.clipboard.writeText(link);
      say("Link copied");
    } catch {
      say("Could not copy the link");
    }
  };
  const send = async () => {
    try {
      await navigator.share({ url: url(), ...(title && { title }) });
    } catch {
      // The viewer closed the sheet, or the browser refused it; the copy button remains.
    }
  };
  return (
    <>
      <button type="button" className="btn" onClick={() => void copy()}>
        {message || label}
      </button>
      {typeof navigator.share === "function" && (
        <button type="button" className="btn" onClick={() => void send()}>
          Send to an app
        </button>
      )}
      <output className="sr">{message}</output>
    </>
  );
}
