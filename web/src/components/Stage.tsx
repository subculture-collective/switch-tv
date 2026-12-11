// The Stage page: a LiveKit room where a streamer talks with the guests they invite.
//
// With #invite=… in the URL it is a guest's page: pick a name and join with camera and
// microphone. Without one, a signed-in streamer joins their own room and makes invite
// links. Join tokens come from the control plane (control/README.md#stage); LiveKit admits
// no one without one.

import { type FormEvent, useEffect, useRef, useState } from "react";
import { api, caption, type Join, type StageTile } from "../stage-room.ts";
import "../styles/stage.css";
import { Shell } from "./Shell.tsx";
import { secret } from "./secret.ts";
import { useStageRoom } from "./useStageRoom.ts";

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * The invite of a guest's page. It leaves the address, which analytics records
 * (deploy/tv/README.md#analytics), and stays in this page's history entry for a reload.
 */
function guestInvite(): string | null {
  const invite = new URLSearchParams(location.hash.slice(1)).get("invite");
  if (invite) {
    history.replaceState({ invite }, "", location.pathname + location.search);
    return invite;
  }
  const kept: unknown = history.state?.invite;
  return typeof kept === "string" ? kept : null;
}

export function Stage() {
  const [invite] = useState(guestInvite);
  const [status, setStatus] = useState(invite ? "you are invited on stage" : "loading");
  const room = useStageRoom(setStatus);

  return (
    <Shell>
      <h1>Stage</h1>
      <p role="status" className="quiet">
        {status}
      </p>
      {invite ? (
        <GuestForm invite={invite} join={room.join} setStatus={setStatus} />
      ) : (
        <HostControls join={room.join} setStatus={setStatus} />
      )}
      {room.inRoom && (
        <button type="button" className="btn" onClick={room.leave}>
          Leave
        </button>
      )}
      <section className="tiles" aria-label="On stage">
        {room.tiles.map((tile) => (
          <Tile key={tile.identity} tile={tile} />
        ))}
      </section>
    </Shell>
  );
}

interface Controls {
  join: (get: () => Promise<Join>) => Promise<void>;
  setStatus: (status: string) => void;
}

function GuestForm({ invite, join, setStatus }: Controls & { invite: string }) {
  const [shown, setShown] = useState(true);
  const [name, setName] = useState("");

  const submit = (event: FormEvent) => {
    event.preventDefault();
    setShown(false);
    join(() => api<Join>("POST", "/api/stage/join", { invite, name })).catch((error) => {
      setShown(true);
      setStatus(message(error));
    });
  };

  if (!shown) return null;
  return (
    <form className="row" onSubmit={submit}>
      <label>
        Your name{" "}
        <input
          name="name"
          required
          autoComplete="nickname"
          value={name}
          onChange={(event) => setName(event.target.value)}
        />
      </label>
      <button type="submit" className="btn fill">
        Join with camera and microphone
      </button>
    </form>
  );
}

function HostControls({ join, setStatus }: Controls) {
  /** Whether the signed-in account may have a stage. */
  const [host, setHost] = useState(false);
  const [opened, setOpened] = useState(false);
  const [link, setLink] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    async function check(): Promise<void> {
      try {
        const me = await api<{ name: string; role: string }>("GET", "/api/me", undefined, {
          signal: controller.signal,
        });
        if (me.role !== "streamer" && me.role !== "admin") {
          setStatus("only streamers have a stage");
          return;
        }
        setHost(true);
        setStatus(`signed in as ${me.name}`);
      } catch {
        if (!controller.signal.aborted) {
          setStatus("sign in as a streamer on the account page");
        }
      }
    }
    void check();
    return () => controller.abort();
  }, [setStatus]);

  const open = () => {
    setOpened(true);
    join(() => api<Join>("POST", "/api/stage/room")).catch((error) => {
      setOpened(false);
      setStatus(message(error));
    });
  };
  const makeInvite = () =>
    api<{ invite_url: string; expires_at: string }>("POST", "/api/stage/invites", {})
      .then((made) => {
        setLink(made.invite_url);
        setStatus(
          `invite link made; it works until ${new Date(made.expires_at).toLocaleTimeString()}`,
        );
      })
      .catch((error) => setStatus(message(error)));
  const revoke = () =>
    api("DELETE", "/api/stage/invites")
      .then(() => {
        setLink(null);
        setStatus("invite links revoked");
      })
      .catch((error) => setStatus(message(error)));

  if (!host) return null;
  return (
    <section className="row">
      {!opened && (
        <button type="button" className="btn fill" onClick={open}>
          Join my stage
        </button>
      )}
      <button type="button" className="btn" onClick={makeInvite}>
        Make an invite link
      </button>
      <button type="button" className="btn" onClick={revoke}>
        Revoke invite links
      </button>
      {link !== null && (
        <input {...secret("invite-link")} aria-label="Invite link" readOnly value={link} />
      )}
    </section>
  );
}

/** One person on stage: their video, and their sound when they are not you. */
function Tile({ tile }: { tile: StageTile }) {
  const video = useRef<HTMLVideoElement>(null);
  const audio = useRef<HTMLAudioElement>(null);

  useEffect(() => {
    const element = video.current;
    const track = tile.video;
    if (!element || !track) return;
    track.attach(element);
    return () => {
      track.detach(element);
    };
  }, [tile.video]);

  useEffect(() => {
    const element = audio.current;
    const track = tile.audio;
    if (!element || !track) return;
    track.attach(element);
    return () => {
      track.detach(element);
    };
  }, [tile.audio]);

  return (
    <figure
      data-identity={tile.identity}
      data-role={tile.role}
      className={tile.local ? "local" : undefined}
    >
      {/* Your own microphone is never played back; a remote one plays from its own element. */}
      <video ref={video} autoPlay playsInline muted />
      {tile.audio && (
        // biome-ignore lint/a11y/useMediaCaption: live speech from the room has no caption track.
        <audio ref={audio} hidden />
      )}
      <figcaption>{caption(tile)}</figcaption>
    </figure>
  );
}
