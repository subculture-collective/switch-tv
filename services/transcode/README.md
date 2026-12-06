# Transcoder

Publishes a rendition ladder for each live stream. Spike S3 chose
`moq transcode` with VA-API, so the transcoder is [transcode.sh](transcode.sh),
which keeps one `moq transcode` process running per stream.

## Run

```sh
make dev         # relay, test pattern and web app
make ingest      # in a second terminal
make transcode   # in a third; the first run builds moq, which takes some minutes
```

Stream to ingest, then open
<http://127.0.0.1:5180/?broadcast=live.hang/transcode.hang>.

Name the streams to transcode in `TRANSCODE_STREAMS` (there is no control plane
yet to list them). `:source-only` marks a stream that gets no transcoder, so no
`<name>/transcode.hang` exists and viewers watch `<name>` itself:

```sh
make transcode TRANSCODE_STREAMS="alice.hang partner.hang:source-only"
```

| Variable            | Default                                                 |
| ------------------- | ------------------------------------------------------- |
| `RELAY_URL`         | `http://127.0.0.1:4480`                                 |
| `TRANSCODE_ENCODER` | `auto`: hardware first (VA-API on Kvant), else OpenH264 |
| `MOQ_BIN`           | `.tools/bin/moq`                                        |
| `TRANSCODE_METRICS_DIR` | unset: no metrics                                   |

A transcoder waits for its stream, ends with it, and is started again a second
later. A transcoder that fails is also restarted, and logs its exit status; that
includes one started before the relay is up.

`moq transcode` serves no metrics. With `TRANSCODE_METRICS_DIR` set to
node-exporter's textfile collector directory, `transcode.sh` keeps a
`switchtv_transcode_<name>.prom` file there for each stream:
`switchtv_transcode_up` (1 while `moq transcode` runs) and the counts of starts and
failed exits. It removes the files when it stops. See [deploy/monitoring](../../deploy/monitoring/README.md).

It connects over QUIC only. With the CLI's WebSocket fallback on, a transcoder
launched just before the relay came up connected over WebSocket and moved to
QUIC about 9 s later; everyone watching a rung at that moment stopped receiving
it.

## The ladder

`<name>/transcode.hang` has a hang catalog that lists the rungs this process
encodes and refers to the source's own video and audio in `<name>`. Nothing is
copied. A rung is decoded and encoded only while someone watches it.

| Source | Video in the catalog                                        |
| ------ | ----------------------------------------------------------- |
| 1080p  | 1080p (source), 720p 3.5 Mbps, 480p 1.5 Mbps, 360p 0.8 Mbps |
| 720p   | 720p (source), 480p, 360p                                   |

A rung taller than the source is left out. A rung of the source's own height is
added only when the source is known to use more bits than the rung, so a 720p
source above 3.5 Mbps is listed with a second, re-encoded 720p.

## Keyframes

Every source group becomes the rung group with the same sequence number, opened
by an IDR, and the rungs have no B-frames. So the groups are 1 s, closed and
aligned **when the streamer sends 1 s keyframes**, as
[ingest](../ingest/README.md#streamer-settings) asks. The transcoder does not
re-key: a source with 4 s keyframes gives 4 s groups in every rung. The source
rendition is the streamer's own encoding, B-frames included.

## Which `moq`

The transcoder uses the same `moq` as ingest:
[scripts/install-moq.sh](../../scripts/install-moq.sh) builds moq-dev at
`650aae7`, the commit spike S3 ran, with `transcode,openh264`, together with
the relay. The player keeps the 0.6.6 release.

| Build (checked 2026-12-04 on Kvant)                 | Result                                                                                |
| --------------------------------------------------- | ------------------------------------------------------------------------------------- |
| moq-cli 0.14.20 release binary                      | no `transcode` command (an opt-in cargo feature)                                      |
| tag `moq-cli-v0.14.20` built with `transcode,vaapi` | exits on the first stream: `vaapi emitted no usable parameter sets` (AMD Radeon iGPU) |
| `650aae7` built with `transcode,openh264`           | works with the pinned relay, CLI subscriber and `@moq/watch` over `moq-lite-06`       |

Replace it with a pinned release once one transcodes on Kvant and carries the
ingest clock fixes.

## Test

- `make check` runs [transcode.test.mjs](transcode.test.mjs): how the script
  drives `moq`, source-only streams included. It needs no build.
- `make e2e-transcode` runs [ladder.e2e.mjs](ladder.e2e.mjs) against a real
  relay with a 720p and a 1080p source: the catalogs, group boundaries by
  sequence number and live, 30 frames and one IDR per 1 s group, I and P
  pictures only, source-only, and a stream that ends and returns. It needs a
  hardware encoder, so GitHub Actions does not run it. Its relay uses port
  `TRANSCODE_PORT` (4500).

## Added latency

Measured 2026-12-04 on Kvant, VA-API, loopback, load average 7–15 on 24 cores.
The limit is 250 ms.

| Source                               | Rung frame arrives after the source frame (median / p95 / max) | Glass to glass, source tile | Glass to glass, rung tiles | Added                                                    |
| ------------------------------------ | -------------------------------------------------------------- | --------------------------- | -------------------------- | -------------------------------------------------------- |
| 720p30 test pattern over `import ts` | 4 / 5 / 10 ms                                                  | 145–146 ms                  | 145–146 ms                 | 0 ms: every tile showed the same frame in 6 of 6 samples |
| 1080p30 over SRT ingest              | 4–5 / 6 / 9 ms                                                 | 244–262 ms                  | 261–278 ms                 | 0 ms in 4 samples, 33 ms (one frame) in 2                |

Glass to glass is spike S1's burned-in clock, read from screenshots of muted
players; every rendition was watched at once, so all rungs were encoding.

To repeat it, with `make dev` and `make transcode TRANSCODE_STREAMS=test.hang`
running:

```sh
node services/transcode/latency.mjs http://127.0.0.1:5180 http://127.0.0.1:4480 test.hang /tmp/shots
```

Spike S3 saw the 360p rung's statistics graph fall to zero between bursts in
the moq-dev demo player. That did not happen here with the pinned `@moq/watch`:
every tile took in bytes in all fifty 200 ms windows, and a CLI subscriber got
a rung frame every 33 ms (longest gap 40 ms). The demo player was not rerun, so
the cause of its graph is still unknown.

## Aged-out groups

A subscriber that joins a rung nobody is encoding, such as the
[recorder's](../recorder/README.md) `moq export fmp4`, asks for the groups
from its `--max-delay` behind the live edge. The transcoder serves those
by fetching the matching source groups. A rung's group keys are timestamps in
microseconds, and the source no longer holds the oldest of them, so it answers
`old`. The pinned `moq` refused only the one key that failed and then fetched
the key one microsecond lower, logging `transcode fetch failed err=old` each
time: about 1,500 warnings a second, until the export ended (#137).
[`moq-transcode-old.patch`](../../scripts/moq-transcode-old.patch) refuses
every key from the fill's floor through the failed one together, since a key
below an aged-out key is older still. It logs that refusal at debug level:
it is the source's answer, not a failure. A live join still asks once for the
gap below each new group, which is one refusal a second per rung.

To reproduce, run a relay, the test pattern and `transcode.sh` on a stream,
wait 8 s, then export its 360p rung for 10 s and count the warnings:

```sh
moq --connect http://127.0.0.1:4480 --broadcast live.hang/transcode.hang \
  export --video-name video/360p --audio off fmp4 >/dev/null
```

Without the patch that gave 15,730 warnings in 10 s. With it there were none,
and with `RUST_LOG=moq_transcode::rung=debug`, 12 refusals. `make e2e-record`
checks the count across the recorder's restarts.

## Limits

- **Software encoding is OpenH264, not x264** (`moq transcode` has no x264), and
  it skips pictures: in a 30 s run with `TRANSCODE_ENCODER=software` (load
  average about 19), keyframes stayed aligned at 1 s but 4 of 31 groups at 480p
  and 7 of 31 at 360p held 27–29 frames instead of 30.
- Capacity with `moq transcode` is not measured; spike S3's figures are from
  ffmpeg.
- Fetching a past group of a rung that nobody had watched returned `not found`.
  Live playback is not affected; rewind or recording from rungs would be.
