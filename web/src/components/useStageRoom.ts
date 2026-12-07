// The Stage page's LiveKit room: it joins with a token from the control plane, keeps the tiles of
// the people on stage, and leaves the room when the page goes away.

import { type RemoteTrack, Room, RoomEvent, type TrackPublication } from "livekit-client";
import { useCallback, useEffect, useRef, useState } from "react";
import { type Join, type StageTile, withoutTrack, withTrack } from "../stage-room.ts";

export function useStageRoom(setStatus: (status: string) => void) {
  const roomRef = useRef<Room | null>(null);
  /** True once the page has gone away, so a join still in flight disconnects. */
  const closed = useRef(false);
  const [tiles, setTiles] = useState<StageTile[]>([]);
  const [inRoom, setInRoom] = useState(false);

  useEffect(() => {
    closed.current = false;
    return () => {
      closed.current = true;
      roomRef.current?.disconnect();
    };
  }, []);

  const join = useCallback(
    async (get: () => Promise<Join>): Promise<void> => {
      setStatus("joining");
      const { url, token, room: name } = await get();
      if (closed.current) return;
      const room = new Room({ adaptiveStream: true, dynacast: true });
      roomRef.current = room;
      // Handlers go on before connecting, or tracks already in the room are missed.
      room
        .on(RoomEvent.TrackSubscribed, (track: RemoteTrack, _pub, participant) =>
          setTiles((shown) => withTrack(shown, track, participant, false)),
        )
        .on(RoomEvent.TrackUnsubscribed, (track: RemoteTrack) =>
          setTiles((shown) => withoutTrack(shown, track)),
        )
        .on(RoomEvent.LocalTrackPublished, (pub: TrackPublication, participant) => {
          const track = pub.track;
          if (track) setTiles((shown) => withTrack(shown, track, participant, true));
        })
        .on(RoomEvent.ParticipantDisconnected, (participant) =>
          setTiles((shown) => shown.filter((tile) => tile.identity !== participant.identity)),
        )
        .on(RoomEvent.Disconnected, () => {
          if (roomRef.current === room) roomRef.current = null;
          setTiles([]);
          setInRoom(false);
          setStatus("left the stage");
        });
      await room.connect(url, token);
      if (closed.current) {
        room.disconnect();
        return;
      }
      setInRoom(true);
      await room.localParticipant.enableCameraAndMicrophone();
      setStatus(`on stage in ${name}`);
    },
    [setStatus],
  );

  const leave = useCallback(() => roomRef.current?.disconnect(), []);

  return { tiles, inRoom, join, leave };
}
