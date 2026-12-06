// Ends a recording's playback in hls.js once both of its tracks are buffered to their end.
//
// With an alternate audio rendition, hls.js 1.7.4 ends the MediaSource only after its switch to
// that track completes (`_streamEnded` callers in stream-controller.ts and
// audio-stream-controller.ts check `altAudio` and `switchingTrack`). It completes the switch
// only when the element plays a buffered audio fragment at readyState 2 or more
// (`checkFragmentChanged` in audio-stream-controller.ts, `checkFragPlaying` in
// base-stream-controller.ts). A viewer who seeks to the last frames before that tick runs
// leaves Chrome at readyState 1, which it keeps until the stream ends: neither moves, and the
// player stalls a frame before the end. So when the element waits inside the last fragment of
// both tracks, this ends the stream as hls.js would.
import type Hls from "hls.js";

interface Fragment {
  type: string;
  start: number;
  end: number;
  endList?: boolean;
}

/** The parts of an Hls instance this uses. */
export interface Player {
  on(
    event: typeof Hls.Events.FRAG_BUFFERED,
    listener: (event: unknown, data: { frag: Fragment }) => void,
  ): void;
  trigger(event: typeof Hls.Events.BUFFER_EOS, data: { type: null }): void;
}

/** How far the buffer may end short of a fragment's end, as in hls.js's `maxBufferHole`. */
const HOLE = 0.1;

export function endAtLastFragments(
  hls: Player,
  events: Pick<typeof Hls.Events, "FRAG_BUFFERED" | "BUFFER_EOS">,
  video: Pick<HTMLMediaElement, "currentTime" | "buffered" | "addEventListener">,
): void {
  const last = new Map<string, Fragment>();
  hls.on(events.FRAG_BUFFERED, (_, { frag }) => {
    if (frag.endList) last.set(frag.type, { type: frag.type, start: frag.start, end: frag.end });
  });
  video.addEventListener("waiting", () => {
    const main = last.get("main");
    const audio = last.get("audio");
    if (!main || !audio) return;
    const at = video.currentTime;
    if (at < Math.max(main.start, audio.start) - HOLE) return;
    const { buffered } = video;
    for (let i = 0; i < buffered.length; i++) {
      if (buffered.start(i) - HOLE <= at && at <= buffered.end(i)) {
        if (buffered.end(i) >= Math.min(main.end, audio.end) - HOLE) {
          hls.trigger(events.BUFFER_EOS, { type: null });
        }
        return;
      }
    }
  });
}
