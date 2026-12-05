// The Stage page: a LiveKit room where a streamer talks with the guests they invite.
//
// With #invite=… in the URL it is a guest's page: pick a name and join with camera and
// microphone. Without one, a signed-in streamer joins their own room and makes invite
// links. Join tokens come from the control plane (control/README.md#stage); LiveKit admits
// no one without one.
import {
  type Participant,
  type RemoteTrack,
  Room,
  RoomEvent,
  type Track,
  type TrackPublication,
} from "livekit-client";
import { element } from "./dom.ts";

interface Join {
  room: string;
  url: string;
  token: string;
  identity: string;
}

const status = element<HTMLElement>("status");
const guestForm = element<HTMLFormElement>("guest");
const guestName = element<HTMLInputElement>("guest-name");
const host = element<HTMLElement>("host");
const inviteLink = element<HTMLInputElement>("invite-link");
const leave = element<HTMLButtonElement>("leave");
const tiles = element<HTMLElement>("tiles");

/** Calls the API and returns the JSON reply, or throws the server's message. */
async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  const response = await fetch(path, {
    method,
    headers: body === undefined ? {} : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const reply = response.status === 204 ? {} : await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(reply.error ?? `${response.status} ${response.statusText}`);
  return reply as T;
}

/** The tile of a participant, made on first use. */
function tile(participant: Participant, local: boolean): HTMLElement {
  const id = participant.identity;
  let figure = tiles.querySelector<HTMLElement>(`figure[data-identity="${CSS.escape(id)}"]`);
  if (!figure) {
    figure = document.createElement("figure");
    figure.dataset.identity = id;
    figure.dataset.role = participant.attributes.role ?? "";
    figure.classList.toggle("local", local);
    const video = document.createElement("video");
    video.autoplay = true;
    video.playsInline = true;
    // Your own microphone is never played back; a remote one plays from its own element.
    video.muted = true;
    const caption = document.createElement("figcaption");
    const role = participant.attributes.role;
    caption.textContent = `${participant.name || id}${role ? ` (${role})` : ""}${local ? ", you" : ""}`;
    figure.append(video, caption);
    tiles.append(figure);
  }
  return figure;
}

function show(track: Track, participant: Participant, local: boolean) {
  const figure = tile(participant, local);
  if (track.kind === "video") {
    track.attach(figure.querySelector("video") as HTMLVideoElement);
  } else if (!local) {
    const audio = track.attach();
    audio.hidden = true;
    figure.append(audio);
  }
}

async function join(get: () => Promise<Join>): Promise<void> {
  status.textContent = "joining";
  const { url, token, room: name } = await get();
  const room = new Room({ adaptiveStream: true, dynacast: true });
  // Handlers go on before connecting, or tracks already in the room are missed.
  room
    .on(RoomEvent.TrackSubscribed, (track: RemoteTrack, _pub, participant) =>
      show(track, participant, false),
    )
    .on(RoomEvent.TrackUnsubscribed, (track: RemoteTrack) => {
      for (const el of track.detach()) if (el instanceof HTMLAudioElement) el.remove();
    })
    .on(RoomEvent.LocalTrackPublished, (pub: TrackPublication, participant) => {
      if (pub.track) show(pub.track, participant, true);
    })
    .on(RoomEvent.ParticipantDisconnected, (participant) => {
      tiles.querySelector(`figure[data-identity="${CSS.escape(participant.identity)}"]`)?.remove();
    })
    .on(RoomEvent.Disconnected, () => {
      tiles.replaceChildren();
      leave.hidden = true;
      status.textContent = "left the stage";
    });
  await room.connect(url, token);
  leave.hidden = false;
  leave.onclick = () => room.disconnect();
  await room.localParticipant.enableCameraAndMicrophone();
  status.textContent = `on stage in ${name}`;
}

function fail(error: unknown) {
  status.textContent = error instanceof Error ? error.message : String(error);
}

const invite = new URLSearchParams(location.hash.slice(1)).get("invite");
if (invite) {
  guestForm.hidden = false;
  status.textContent = "you are invited on stage";
  guestForm.addEventListener("submit", (event) => {
    event.preventDefault();
    guestForm.hidden = true;
    join(() => api<Join>("POST", "/api/stage/join", { invite, name: guestName.value })).catch(
      (error) => {
        guestForm.hidden = false;
        fail(error);
      },
    );
  });
} else {
  api<{ name: string; role: string }>("GET", "/api/me")
    .then((me) => {
      if (me.role !== "streamer" && me.role !== "admin") {
        status.textContent = "only streamers have a stage";
        return;
      }
      host.hidden = false;
      status.textContent = `signed in as ${me.name}`;
      element("open").onclick = () => {
        element("open").hidden = true;
        join(() => api<Join>("POST", "/api/stage/room")).catch(fail);
      };
      element("invite").onclick = () =>
        api<{ invite_url: string; expires_at: string }>("POST", "/api/stage/invites", {})
          .then((made) => {
            inviteLink.value = made.invite_url;
            inviteLink.hidden = false;
            status.textContent = `invite link made; it works until ${new Date(made.expires_at).toLocaleTimeString()}`;
          })
          .catch(fail);
      element("revoke").onclick = () =>
        api("DELETE", "/api/stage/invites")
          .then(() => {
            inviteLink.hidden = true;
            status.textContent = "invite links revoked";
          })
          .catch(fail);
    })
    .catch(() => {
      status.textContent = "sign in as a streamer on the account page";
    });
}
