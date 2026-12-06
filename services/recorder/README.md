# Recorder

Records every rendition of each live stream to object storage as CMAF segments,
with an index of their capture times. It copies what the relay carries and
encodes nothing. Storage is a Cloudflare R2 bucket reached through the S3 API,
as the owner chose in #61 ([spike S8](../../spikes/s8-recording-storage/README.md)).
Any S3-compatible store that accepts path-style requests signed with Signature
Version 4 works; the integration test uses Garage.

## Run

```sh
make dev                      # relay, test pattern and web app
INGEST_AUTH=off make ingest   # in a second terminal
make transcode                # in a third, for the rungs
make record                   # in a fourth, with the store's variables set
```

Name the streams in `RECORD_STREAMS`, which defaults to `TRANSCODE_STREAMS`.
Mark a stream that gets no ladder `:source-only`, as for the transcoder:

```sh
make record RECORD_STREAMS="alice.hang partner.hang:source-only"
```

| Variable                | Default                 |
| ----------------------- | ----------------------- |
| `RECORD_S3_ENDPOINT`    | required: `https://<account>.r2.cloudflarestorage.com`, without the bucket |
| `RECORD_S3_BUCKET`      | required                |
| `AWS_ACCESS_KEY_ID`     | required                |
| `AWS_SECRET_ACCESS_KEY` | required                |
| `RECORD_S3_REGION`      | `auto`, which R2 takes  |
| `RECORD_PREFIX`         | none; prepended to every key |
| `RECORD_SEGMENT`        | `4s`                    |
| `RELAY_URL`             | `http://127.0.0.1:4480` |
| `RELAY_SIGNING_KEY`     | unset                   |
| `RELAY_SUBSCRIBE_TTL`   | `720h`                  |
| `MOQ_BIN`               | `.tools/bin/moq`        |

A relay that needs [tokens](../../control/README.md#relay-sessions) takes
`RELAY_SIGNING_KEY`, as for the packager: `recorder.sh` signs a token that may
only subscribe to its streams, for `RELAY_SUBSCRIBE_TTL`. Restart the recorder
before that runs out. The recorder never passes the store's credentials to the
`moq` processes it starts, and never logs them.

### R2

The owner creates the bucket, its API token and its lifecycle rule (#127); the
code sets none of them. For an R2 API token, the access key ID is the token's
ID, and the secret access key is the SHA-256 of the token's value, in hex.

On Kvant the four required variables are in `/etc/switch-tv/recorder/r2.env`
(root only). A systemd service reads them with:

```ini
[Service]
EnvironmentFile=/etc/switch-tv/recorder/r2.env
ExecStart=/path/to/switch-tv/services/recorder/recorder.sh live.hang
KillSignal=SIGTERM
TimeoutStopSec=40
```

On SIGTERM the recorder closes each rendition's segment early and uploads it
with the index, for up to 30 s, so give systemd longer than that.

## What it writes

For each stream, recording and rendition:

```
<prefix><stream>/<recording>/<rendition>/init-<hash>.mp4
<prefix><stream>/<recording>/<rendition>/000001.m4s, 000002.m4s, ...
<prefix><stream>/<recording>/<rendition>/index.json
```

- `<recording>` is the catalog's clock, the capture time of presentation time
  zero, such as `20261205T211135.123456Z`. A broadcast keeps one name for as
  long as it is live, so a restarted recorder continues the same recording. A
  publisher that gives no clock gets the time the recorder first saw it, and a
  restart then starts a new recording.
- Renditions are `source` and `audio` from the stream's catalog, and each rung
  of `<stream>/transcode.hang` by name, such as `480p`. Each is one track.
- `init-<hash>.mp4` is the initialization segment, named by its content. If it
  changes mid-stream, the new segments name the new one.
- Each `.m4s` is the `moof` and `mdat` pairs of about `RECORD_SEGMENT` of media.
  A video segment starts at a keyframe, so one may run one group (1 s) over.
  Played after its initialization segment, a run of segments is one CMAF track.

`index.json`:

```json
{
  "broadcast": "live.hang/transcode.hang",
  "track": "video/480p",
  "kind": "video",
  "segments": [
    {
      "uri": "000001.m4s",
      "init": "init-1a2b3c4d5e6f7a8b.mp4",
      "timescale": 30000,
      "start": 60640,
      "duration": 120000,
      "capture": "2026-12-05T21:11:37.142333Z",
      "bytes": 712345
    }
  ],
  "ended": true
}
```

`start` and `duration` are in the track's `timescale`, on MoQ's presentation
timeline. `capture` is the catalog's clock plus `start`: the wall-clock time the
first frame was captured, as [web/player/clock.ts](../../web/player/clock.ts)
computes it for the player. It is `null` when the publisher gives no clock, or
one more than an hour from now. `ended` turns true when the broadcast ends.

Every segment also carries its own `init`, `timescale`, `start`, `duration`,
`capture` and `bytes` as `x-amz-meta-*` metadata. The index is rewritten once a
minute and when a rendition stops, which adds about one write per 15 segments. A restarted recorder reads the index and then
the metadata of any segment written after it.

## How it works

For each rendition the recorder runs:

```
relay ── moq export --video-name <track> --audio off fmp4 ──▶ recorder ──▶ bucket
```

(`--video off --audio-name <track>` for the sound.) It reads the stream's
catalog and ladder every second and starts an export for any rendition not yet
recording. It cuts the export's fragments into segments, at keyframes, and
uploads them in order, retrying until the store takes each one. Up to 64
segments wait per rendition; if the store falls that far behind, the export
waits and the relay skips what it cannot hold.

The pinned `moq export archive` was not used: it needs `moq-lite-07-wip`, does
not record the rungs and does not write CMAF (spike S8).

**No extra encode.** The recorder runs only `moq export`, which copies frames.
The rungs come from the transcoder, which encodes them for viewers. A stream
that is recorded but not transcoded is recorded as its source and sound only.

**Restarts.** The export starts from the newest groups the relay holds, which
often reach back before the restart. The recorder drops anything captured before
the end of the last stored segment, so nothing is stored twice. A recorder
killed outright loses the segment it was cutting, less what the relay still
held; one stopped with SIGTERM uploads that segment first and loses only the
time it is down.

**Stream end.** The export ends when the broadcast does, cleanly or with an
error if the publisher was withdrawn at once. The recorder uploads the last,
shorter segment and marks the index `ended` once the catalog is gone.

**`--max-delay`.** The export holds each group of a rung until the export's
`--max-delay` passes, then moves on. At its default of 500 ms the rungs arrive
about 1 s behind and whole. At 10 s they sat 10 s behind and dropped groups, so
the recorder keeps the default.

## Test

`make check` runs the unit tests, which include the AWS signature examples.

`make e2e-record` runs [record.e2e.mjs](record.e2e.mjs). It downloads Garage
([scripts/install-garage.sh](../../scripts/install-garage.sh)), runs it as a
single-node store with a random key, starts a relay, the test pattern and the
transcoder, and records a 60 s broadcast. Partway through it kills the recorder
outright, and later stops it with SIGTERM, starting it again each time. It
checks that:

- each of `source`, `audio`, `480p` and `360p` has 11 to 18 segments, numbered
  in order, none longer than 5 s, with capture times inside the broadcast and
  no overlap;
- media is missing only at the restarts: at most 8 s at the kill and 3 s at
  the stop;
- the segments play as one track from their initialization segment, at 30
  frames a second for the source and 46.9 packets a second for the sound;
- every rendition ends within one group of the source, and the source within
  3 s of the broadcast's end;
- the recorder's only children are `moq ... export ... fmp4`.

The relay uses `E2E_RELAY_PORT` (default 4620) and Garage `E2E_RECORD_S3_PORT`
(default 4670) and the port after it. CI runs it after `make e2e`.

On Kvant on 2026-12-05 (VA-API rungs), a run gave for every rendition 15
segments over 56 to 58.5 s, and lost 1 to 2 s at the kill and at most 1 s at the
stop. Every rung ended with the source; the sound ended 0.9 s after it.

## Limits

- Tested only against Garage. No request has gone to R2 from this code.
- Old recordings are deleted by the bucket's lifecycle rule (#127), not by the
  recorder. controld plays finished recordings back
  ([control/README.md](../../control/README.md#past-broadcasts)). Clips point at
  a recording's segments, so they go with it
  ([clips](../../control/README.md#clips)).
- Streams are named on the command line; nothing asks the control plane which
  are live.
- If the upload backlog passes 64 segments (about 4 minutes), the export waits
  and media is lost. Nothing alerts on that yet.
- Only H.264 with AAC from the test pattern was tested; WHIP with Opus was not.
