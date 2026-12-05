# Spike S8: where recordings live

Issue #61 (H1). Run on 2026-12-05 on Kvant, on loopback.

Question: where should recordings live in the homelab phase, how much space does a 3-hour stream with the whole ladder take, and what retention keeps it affordable?

**Status: decided.** The owner chose R2, every rendition, kept for 30 days (#61). The recorder is [services/recorder](../../services/recorder/README.md) (#63); the bucket's lifecycle rule is #127. The spike itself bought nothing, used no bucket or account, and changed nothing on another host.

## Recommendation

1. **Keep recordings in a Cloudflare R2 bucket.**
2. **Record every rendition.** A 3-hour stream takes **16.8 GB** as CMAF.
3. **Delete recordings after 30 days** with a bucket lifecycle rule.
4. **Budget under $10 a month** at one 3-hour stream a day (about $7.40 for 504 GB), or about $3 at three a week.

Why R2:

- Replays cost nothing in transfer, and don't use the home uplink.
- There is no base fee, so a quiet month costs cents.
- It documents `If-None-Match: *` on writes, which the moq-dev archive code needs (see [What this means for the recorder](#what-this-means-for-the-recorder-63)).
- Cloudflare is already our outside relay vendor, and its terms point video served through its CDN at its paid services.

What it gives up: price per GB. Hetzner's flat fee becomes cheaper at around 500 GB stored, and Backblaze B2 costs less than half as much per GB. Choose Hetzner instead if you expect more than a daily stream kept for 30 days.

## Size of a 3-hour stream

A 1080p source went through `services/transcode/transcode.sh` (VA-API on Kvant's iGPU), and each rendition was recorded for 5 minutes as CMAF with one fragment per 1 s group ([measure.mjs](measure.mjs)). Sizes are `moof` plus `mdat` bytes per second of media, times 10,800 s. 1 GB is 10⁹ bytes.

The sources were encoded as a streamer would send them: x264, 6 Mbps constant bitrate, 1 s keyframes, no B-frames, AAC 128 kbps. The noisy picture is `testsrc2` with noise, which is hard to compress. The still picture is unmoving colour bars, padded to 6 Mbps.

| Rendition      | Target   | Noisy, 30 fps  | GB per 3 h | Noisy, 60 fps  | GB per 3 h | Still, 30 fps | GB per 3 h |
| -------------- | -------- | -------------- | ---------- | -------------- | ---------- | ------------- | ---------- |
| 1080p (source) | 6 Mbps   | 6.02 Mbps      | 8.12       | 6.03 Mbps      | 8.14       | 6.01 Mbps     | 8.11       |
| 720p           | 3.5 Mbps | 3.74 Mbps      | 5.05       | 3.82 Mbps      | 5.16       | 0.034 Mbps    | 0.05       |
| 480p           | 1.5 Mbps | 1.66 Mbps      | 2.24       | 1.62 Mbps      | 2.19       | 0.028 Mbps    | 0.04       |
| 360p           | 0.8 Mbps | 0.89 Mbps      | 1.20       | 0.86 Mbps      | 1.16       | 0.020 Mbps    | 0.03       |
| Audio (source) | 128 kbps | 0.137 Mbps     | 0.19       | 0.137 Mbps     | 0.19       | 0.137 Mbps    | 0.19       |
| **All**        |          | **12.45 Mbps** | **16.8**   | **12.47 Mbps** | **16.8**   | **6.23 Mbps** | **8.4**    |

- **Budget with 16.8 GB.** The rungs overshoot their targets by 7–11% on the noisy picture. Real content falls between the two pictures, because the VA-API rungs shrink when the picture is easy.
- The source is the streamer's own encoding. Each extra 1 Mbps of source adds 1.35 GB per 3 hours.
- Source and audio alone are 8.3 GB. 720p and audio alone are 5.2 GB.
- Container overhead is under 1% on video that has real content, and 7% on audio, which has a fragment about every 0.17 s.
- The ladder depends on the source's bitrate: a rung at or above it is not made. In one trial, unpadded still bars arrived at 172 kbps and the ladder listed no rungs at all.
- In the 5-minute run the host's load average went from 28 to 112, mostly from other jobs. Every 30 fps rung kept 30 frames a second; the 60 fps rungs averaged 59.8.
- The rung recordings of the noisy sources began 1 s after the source's, and 3 s after it in a shorter trial. They also held 1 to 11 s less media than the source file recorded alongside, in most runs about 10 s, which is the export's `--max-delay`. The cause was not investigated. The rates above are per second of media, so it does not change them.
- The 5-minute run used `main` at `1576157`. A 40 s run after rebasing onto `c04b6de` gave the same rates for the noisy sources within 1%.

## Retention cost

Monthly cost once the retention window is full ([costs.mjs](costs.mjs)), with every rendition kept (16.8 GB per stream) and one object per track per 4 s. Prices are list prices read on 2026-12-05; Hetzner's exclude VAT.

| 3-hour streams | Kept for    | Stored     | R2        | Backblaze B2 | Hetzner   |
| -------------- | ----------- | ---------- | --------- | ------------ | --------- |
| 3 a week       | 7 days      | 51 GB      | $0.61     | $0.28        | €6.49     |
| 3 a week       | 30 days     | 218 GB     | $3.13     | $1.45        | €6.49     |
| 3 a week       | 90 days     | 655 GB     | $9.68     | $4.48        | €6.49     |
| 1 a day        | 7 days      | 118 GB     | $1.61     | $0.75        | €6.49     |
| **1 a day**    | **30 days** | **504 GB** | **$7.41** | **$3.43**    | **€6.49** |
| 1 a day        | 90 days     | 1.5 TB     | $22.53    | $10.44       | €9.74     |
| 5 a day        | 7 days      | 588 GB     | $13.28    | $4.02        | €6.49     |
| 5 a day        | 30 days     | 2.5 TB     | $42.26    | $17.44       | €16.14    |
| 5 a day        | 90 days     | 7.6 TB     | $117.86   | $52.47       | €48.15    |

Keeping only source and audio roughly halves the stored bytes: at one stream a day for 30 days, 249 GB, which is $3.59 on R2, $1.66 on B2 and still €6.49 on Hetzner. `node costs.mjs` prints every case.

**Object size matters on R2.** Writes are free up to 1 million a month. With one object per track per 1 s instead of 4 s, add about $2.80 a month at one stream a day and $27 at five.

**Replays**, per 1,000 viewer-hours at 720p with audio (about 1.75 TB):

| Store   | Transfer charge                                                                                    |
| ------- | -------------------------------------------------------------------------------------------------- |
| R2      | None. 1.8 million reads, inside the 10 million free a month                                        |
| B2      | None up to 3 times the stored amount each month, then $0.01/GB (about $17.50 if all of it is over) |
| Hetzner | 1 TB a month included with the base fee, then €1 per TB                                            |
| Almaz   | No charge; it comes out of the home uplink                                                         |

**Upload.** Recording every rendition to a paid bucket sends 12.45 Mbps (5.6 GB an hour) per live stream out of the home uplink. Ten streams at once are 125 Mbps of the 1 Gbps.

## Options

|                    | Cloudflare R2                                                                      | Backblaze B2                           | Hetzner Object Storage                                                            | Garage on Almaz                               |
| ------------------ | ---------------------------------------------------------------------------------- | -------------------------------------- | --------------------------------------------------------------------------------- | --------------------------------------------- |
| Price              | $0.015/GB-month, first 10 GB free                                                  | $6.95/TB per 30 days, first 10 GB free | €6.49/month with 1 TB, then €0.0087 per TB-hour (about €6.35 a month per TB)      | No fee; uses our disks                        |
| Writes and reads   | $4.50 per million writes after 1 million; $0.36 per million reads after 10 million | Free for S3 calls                      | Free                                                                              | Free                                          |
| Transfer out       | Free                                                                               | Free to 3× storage, then $0.01/GB      | 1 TB included, then €1/TB                                                         | Home uplink                                   |
| Create-only writes | Documented                                                                         | Refused, per the moq-archive docs      | Not stated in its docs; not tested                                                | Ignored, per a third-party report; not tested |
| Expiry rules       | Yes; objects go within about 24 hours of expiring                                  | Not checked                            | Not checked                                                                       | Expiry supported                              |
| Other              | Custom domain needed for production playback                                       |                                        | 64 KB minimum billed per object (a 1 s audio segment is 17 KB). EU locations only | One copy unless we add more                   |

MinIO is not an option: its [community repository](https://github.com/minio/minio) was archived on 2026-04-25 and says it is no longer maintained. If recordings stay at home, use Garage.

Sources, all read 2026-12-05:

- R2: [pricing](https://developers.cloudflare.com/r2/pricing/) (modified 2026-10-30), [S3 API](https://developers.cloudflare.com/r2/api/s3/api/) (2026-11-10), [lifecycle rules](https://developers.cloudflare.com/r2/buckets/object-lifecycles/) (2026-10-26), [API tokens](https://developers.cloudflare.com/r2/api/tokens/) (2026-10-01), [public buckets](https://developers.cloudflare.com/r2/buckets/public-buckets/) (2026-11-12)
- Cloudflare [Service-Specific Terms](https://www.cloudflare.com/service-specific-terms-application-services/) (updated 2026-09-28): Free, Pro and Business plans must use paid services such as the Developer Platform or Stream to serve video through the CDN
- Backblaze: [pricing](https://www.backblaze.com/cloud-storage/pricing) and [transaction pricing](https://www.backblaze.com/cloud-storage/transaction-pricing) (undated; the transaction page also shows an older $0.005/GB storage figure)
- Hetzner: [Object Storage](https://www.hetzner.com/storage/object-storage/) (undated), [supported actions](https://docs.hetzner.com/storage/object-storage/supported-actions/) (2024-09-23)
- Garage: [S3 compatibility](https://garagehq.deuxfleurs.fr/documentation/reference-manual/s3-compatibility/) (undated); [third-party report](https://github.com/djosh34/s3-smb/issues/578) (2026-10-05) that it ignores conditional headers on writes

## Almaz disks

Read with `df`, `/etc/snapraid.conf` and `/etc/fstab` on 2026-12-05:

| Mount         | What                                        | Size    | Free               |
| ------------- | ------------------------------------------- | ------- | ------------------ |
| `/mnt/arkhiv` | mergerfs over the three SnapRAID data disks | 11 TiB  | 660 GiB (94% full) |
| `/mnt/rezerv` | SnapRAID parity disk                        | 3.6 TiB | 166 GiB            |
| `/mnt/impuls` | SSD, not in SnapRAID                        | 1.8 TiB | 378 GiB            |
| `/mnt/spektr` | SSD, not in SnapRAID                        | 916 GiB | 200 GiB            |
| `/`           | NVMe system disk                            | 936 GiB | 300 GiB            |

- **The media pool is nearly full, and parity is fuller.** Each data disk has 220 GiB free, the parity disk 166 GiB. Parity has to be as large as the fullest data disk, so it is likely to run out first.
- SnapRAID suits files that rarely change. Recordings are written all the time and deleted on a schedule, and deletions between syncs weaken recovery of the other files.
- `/mnt/impuls` has the most room outside the pool: 378 GiB (406 GB), or about 24 three-hour streams with every rendition, if nothing else grows. That does not hold one stream a day for 30 days (504 GB). It would be a single copy.
- Replays would leave through the home uplink, which live viewers share. Serving them through Cloudflare's CDN without an Enterprise plan would run against the terms above.

For development and tests, a directory on Kvant (1.4 TiB free on `/home`) costs nothing and needs no credentials.

## What this means for the recorder (#63)

The pinned `moq` has `export archive`, which records broadcasts to a directory or an S3, GCS or Azure store. It is not enough for #63:

| Finding                                            | Evidence                                                                                                                                                                                                                                                    |
| -------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| It needs the opt-in `moq-lite-07-wip` on every hop | On our default `moq-lite-06`, every recording ended with `source: unsupported` and stored nothing                                                                                                                                                           |
| It does not record the rungs                       | On `moq-lite-07-wip` it stored the source's video, audio and catalogs. Of `<name>.hang/transcode.hang` it stored only the catalogs, even while other subscribers watched every rung                                                                         |
| It does not write CMAF                             | It stores frames in its own object format, cut about every 2 s (47 video objects for about 90 s). `import archive` replays them over MoQ                                                                                                                    |
| It needs create-only writes                        | The [pinned docs](https://github.com/moq-dev/moq/blob/650aae78153aace7a8d13f2a297ea02b9cdb9ffa/doc/concept/archives.md) say the CLI always sends `If-None-Match: *`, and that B2 refuses it. The docs also say tracks served only on request are not listed |

So #63 should have its own recorder that reads the catalogs, subscribes to each rendition by name, writes CMAF segments of about 4 s, and uploads them. [services/packager](../../services/packager/README.md) already reads every rendition this way, with `moq export fmp4`, to serve LL-HLS, and [measure.mjs](measure.mjs) records with the same command. The recorder should also check that no rendition is cut short when a stream ends.

Recording the rungs adds no second encode. On a stream the packager serves, every rung is already encoded for the whole stream. On any other stream, recording keeps a full ladder of the iGPU busy, viewers or not; spike S3 put the iGPU at about 8 ladders (measured with ffmpeg). Recording only source and audio avoids that, and gives replays one quality.

## What the owner must decide or provide

Decide:

1. **Where:** R2 (recommended), Hetzner, B2, or Garage on Almaz.
2. **What and how long:** every rendition for 30 days (recommended), or source and audio only, or another window.
3. **Money:** accept a usage-billed R2 subscription, expected under $10 a month at one 3-hour stream a day. It grows with streaming hours; five a day for 30 days is about $42.

Provide, for R2:

1. R2 enabled on the Cloudflare account, with its payment method, and a billing notification set.
2. A bucket, for example `switch-tv-recordings`.
3. An R2 API token with **Object Read & Write**, scoped to that bucket. Keep its Access Key ID, Secret Access Key and the endpoint `https://<ACCOUNT_ID>.r2.cloudflarestorage.com` in the secret store.
4. A lifecycle rule on the bucket that deletes objects after 30 days, set in the dashboard.
5. Later, for #67: a custom domain for the bucket (for example `vod.subcult.tv`), in a zone of the same account.

If instead Garage on Almaz: name the disk (`/mnt/impuls` suggested) and a size cap, approve a new service and its port on Almaz, and accept one copy of every recording.

## Not established

- Nothing ran against a real bucket or a Garage server. In particular, no write to R2 was tested.
- Real streams. Only synthetic pictures and a tone were measured.
- Sources above 6 Mbps, 720p sources, and the audio-only rung in the plan's ladder, which the transcoder does not publish.
- Prices in other currencies, taxes, and Hetzner's VAT for this account.
- Whether `moq-lite-07-wip` works with our player.
- Backups of recordings. Every figure above is one copy as the store keeps it.

## Revisit when

- Stored recordings pass about 500 GB, or the monthly bill passes the budget.
- The first real streams give true bitrates and replay hours.
- AV1 rungs are added (#91), or the ladder changes.
- `moq export archive` records on-demand tracks or writes CMAF.

## Reproduce

```sh
scripts/install-moq.sh
# 5 minutes of every rendition as CMAF; needs a hardware H.264 encoder. Results in .tools/s8.
systemd-run --user --scope --slice=batch.slice node spikes/s8-recording-storage/measure.mjs
# The archive recorder, on the protocol version it needs.
MOQ_CONNECT_VERSION=moq-lite-07-wip MOQ_LISTEN_VERSION=moq-lite-07-wip SECONDS_TO_RECORD=90 \
  systemd-run --user --scope --slice=batch.slice \
  node spikes/s8-recording-storage/measure.mjs .tools/s8-archive
node spikes/s8-recording-storage/costs.mjs
```

The relay uses port 4600 (`RELAY_PORT`). [sizes.mjs](sizes.mjs) counts the bytes. The still-bars trial without padding, and the first protocol trial, came from earlier variations of the script that are not committed.
