# zaal.subcult.tv on Kvant

Issue #134. Everything the phase 2 exit show needs, as system services on Kvant, beside the relay ([deploy/relay](../relay/README.md)) and LiveKit ([deploy/stage](../stage/README.md)) already running there. The owner chose:

- the product site and the web app at `https://zaal.subcult.tv`, through the Cloudflare tunnel and Caddy on Almaz (the site answers `/` and `/docs/`; [front.Caddyfile](front.Caddyfile) has the routes);
- everything on Kvant, Postgres and NATS included;
- streamers and Stage guests on the LAN only.

```
browser ── Cloudflare tunnel ── Almaz Caddy ── 10.0.0.50:4700 web front (Caddy on Kvant)
                                                  ├── /                     the built pages
                                                  ├── /api/…                controld 127.0.0.1:4701 (VOD and clips too)
                                                  ├── /connection/websocket Centrifugo 127.0.0.1:4705
                                                  └── /hls/…                packager 127.0.0.1:4707
browser ── relay.subcult.tv (MoQ) and stage.subcult.tv (LiveKit), as before
streamer on the LAN ── SRT or RTMP ── ingest on 10.0.0.50 ── relay
```

## Parts

| Unit | Listens on | What |
|---|---|---|
| `switch-tv-web` | `10.0.0.50:4700` | Caddy 2.11.9 (pinned by SHA-256 in `install.sh`): the pages from `web/dist` with the cross-origin isolation headers, and the routes above. Config `front.Caddyfile`, installed as `/etc/switch-tv/web/Caddyfile` |
| `switch-tv-control` | `127.0.0.1:4701`, internal API `127.0.0.1:4702` | controld, as user `switchtv`. Viewer tokens for `https://relay.subcult.tv`, Stage tokens for `wss://stage.subcult.tv`, LL-HLS at `/hls/{broadcast}/index.m3u8`, past broadcasts from R2 |
| `postgresql` | Unix socket, `127.0.0.1:5432`, `100.89.86.53:5432` | Debian's Postgres 17. Database `switchtv`, owned by role `switchtv` (peer authentication). Role `switchtv_grafana` may only read `qoe_events`, from Dozor |
| `switch-tv-nats` | `127.0.0.1:4704` | nats-server with JetStream, data in `/var/lib/private/switch-tv-nats` |
| `switch-tv-chat` | `127.0.0.1:4706` | The chat service |
| `switch-tv-chat-gateway` | `127.0.0.1:4705` | Centrifugo; accepts the origin `https://zaal.subcult.tv` only |
| `switch-tv-ingest` | per streamer, below | `ingest.sh` and `ingestd`; checks stream keys with controld |
| `switch-tv-transcode` | none | `moq transcode` with VA-API, as user `switchtv` |
| `switch-tv-packager` | `127.0.0.1:4707`, MediaMTX on `127.0.0.1:4708` and 4709/udp | LL-HLS of each streamer, and of `probe.hang` so the default watch page has a fallback |
| `switch-tv-recorder` | none | Every rendition to R2, from `/etc/switch-tv/recorder/r2.env` |
| `switch-tv-mixer` | none | One headless Chromium a streamer on `http://10.0.0.50:4700/compositor.html`, mixing their Stage room into their broadcast |
| `switch-tv-backup.timer` | none | The nightly [backup](#backup) |
| `switch-tv-probe`, `-probe-stream`, `-probe-packager` | `100.89.86.53:9107`, `10.0.0.50:4463` | The test stream `probe.hang` and Kvant's probe, from [deploy/probe](../probe/install.sh) ([monitoring](../monitoring/README.md#probes-and-alerts)) |

Every service that signs relay tokens (controld, ingest, transcoder, packager, recorder) gets `/etc/switch-tv/relay-auth/signing.jwk` as a systemd credential; the key stays root-only. Metrics are on the tailnet address, as [deploy/monitoring](../monitoring/README.md#what-each-component-serves) lists: 9102 controld, 9103 ingest, 9104 MediaMTX, 9105 Centrifugo, 9106 chat, 9107 probe, and 9101 the relay.

### Streamers and their ports

A listener bridges one broadcast, so each streamer has their own ports. `install.sh` takes the lower-case display names in `STREAMERS` (up to 5) and writes `/etc/switch-tv/streams.env`. The streamer at position *i* (from 0) gets:

| Port | Protocol | Who |
|---|---|---|
| 4710 + 10*i* | SRT, UDP | LAN |
| 4711 + 10*i* | WHIP, TCP and UDP | closed by the firewall |
| 4712 + 10*i* | RTMP, TCP | LAN |
| 4713 + 10*i* | Stage mix, loopback | the mixer |

So the first streamer sends to `srt://10.0.0.50:4710?streamid=<key>` or `rtmp://10.0.0.50:4712/live` with their stream key, made on `https://zaal.subcult.tv/account.html` once they have the streamer role ([control](../../control/README.md#run-locally) shows `set-role`; on Kvant run it as below). Each is transcoded, packaged, recorded and mixed.

```sh
sudo -u switchtv env DATABASE_URL='postgres://switchtv@/switchtv?host=/run/postgresql' \
  /usr/local/lib/switch-tv/bin/controld set-role <email> streamer
```

### Secrets

Made on the host by `install.sh`, root-only (600), never printed:

| File | Holds |
|---|---|
| `/etc/switch-tv/chat/token-secret` | The chat token secret |
| `/etc/switch-tv/chat/gateway.env` | The same secret, for Centrifugo |
| `/etc/switch-tv/control/control.env` | The chat secret, the two-factor key, LiveKit's API secret (copied from `/etc/switch-tv/stage/keys.yaml`), and the relay URL the directory reads, with a token that may watch every broadcast for a year; each run signs a new one |
| `/etc/switch-tv/control/grafana-db-password` | The password of `switchtv_grafana` |
| `/etc/switch-tv/control/two-factor-key` | `TWO_FACTOR_KEY`, which seals two-factor secrets in the database. Keep it; the [backup](#backup) holds it apart from the database: a new key stops every enrolled authenticator app (backup codes still work) |
| `/etc/switch-tv/probe-*.env` | The probe's relay tokens ([deploy/probe](../probe/install.sh)) |

Email goes to files in `/var/lib/switch-tv-control/mail` until `/etc/switch-tv/control/mail.env` (root, 600) sets `BREVO_API_KEY`; then controld sends through Brevo. Viewers cannot confirm their address before that, so create it before the show and restart `switch-tv-control`. The sender must be one Brevo has verified: the default, `info@subcult.tv`, is not, so Kvant's file also sets `MAIL_FROM=noreply@subcult.tv`.

Channel emotes need a bucket: until `/etc/switch-tv/control/emote.env` (root, 600) sets `EMOTE_S3_*`, emote uploads and images answer 503. On Kvant it names the R2 bucket `zaal-emotes` ([control/README.md](../../control/README.md#emotes)). Like `mail.env`, `install.sh` never writes it; restart `switch-tv-control` after changing it.

controld reads past broadcasts with the recorder's R2 key. The control plane's README asks for a read-only key instead: put one in `/etc/switch-tv/control/r2-read.env` and point the `EnvironmentFile` line of `switch-tv-control.service` at it.

### Firewall

| Rule | Why |
|---|---|
| TCP 4700 from `10.0.0.200` to `10.0.0.50` | Almaz Caddy reaches the web front |
| UDP 4710,4720,4730,4740,4750 from `10.0.0.0/24` | SRT ingest |
| TCP 4712,4722,4732,4742,4752 from `10.0.0.0/24` | RTMP ingest |
| TCP 9101:9107 on `tailscale0` from Dozor `100.122.18.109` | Metrics |
| TCP 5432 on `tailscale0` from Dozor | Grafana's QoE dashboard |

NATS and the chat service are on loopback without authentication. Centrifugo takes NATS credentials only in its broker URL, which it logs, so NATS has none: any process on Kvant could post chat messages or lift bans ([deploy/chat](../chat/README.md#before-this-leaves-a-development-machine)).

## Install or upgrade

On Kvant, from a checkout of `main`. Check `free -h` and `df -h` first; the first build takes 10 minutes or more.

```sh
systemd-run --user --scope -p Slice=batch.slice deploy/tv/build.sh
sudo NODE="$(mise which node)" STREAMERS="<name> ..." deploy/tv/install.sh
```

`build.sh` builds as you, into the checkout: the pinned moq, nats-server, Centrifugo and MediaMTX, the Go and Rust services, the web app for `https://zaal.subcult.tv` (`TV_ORIGIN` changes it) and the mixer's Chromium. `install.sh` copies all of it and the product site (`site/`) to `/usr/local/lib/switch-tv`, installs Postgres 17 if missing, makes the secrets, installs and restarts the units, installs the probe and adds the firewall rules. It is idempotent; leave out `STREAMERS` to keep the list. The relay and LiveKit are not restarted.

Then, on Almaz:

1. Copy `zaal.Caddyfile` to `/srv/apps/management/config/caddy/sites/zaal.Caddyfile`, keep a copy of the Caddyfile as `Caddyfile.before-zaal-<timestamp>`, import the new site at its end and reload Caddy. It sends the whole site to `10.0.0.50:4700`.
2. The tunnel's `*.subcult.tv` rule already covers `zaal.subcult.tv`.

Until 2026-12-07 the app was at `tv.subcult.tv` (Almaz `sites/tv.Caddyfile`). That name was retired when the app moved here; passkeys made there do not work on the new origin, so those users sign in with their password and add a passkey again.

On Dozor, the dashboards and scrape jobs in [deploy/monitoring](../monitoring/README.md#apply-on-dozor-and-kvant): the Postgres data source uses `100.89.86.53:5432`, database `switchtv`, user `switchtv_grafana` and the password in `/etc/switch-tv/control/grafana-db-password` (copy it file to file into Grafana's secret store).

Record the units, ports, firewall rules and rollback in Machinum's Kvant briefing (`10-inventory/Host Briefings/kvant.md`), with the date and the checks below.

## Check

```sh
systemctl is-active switch-tv-{nats,chat,chat-gateway,control,web,ingest,transcode,packager,recorder,mixer,probe,probe-stream,probe-packager}
curl -s -D - -o /dev/null http://10.0.0.50:4700/ | grep -i cross-origin   # both isolation headers
curl -s http://10.0.0.50:4700/api/directory                               # live channels
curl -s http://100.89.86.53:9107/metrics | grep '^switchtv_probe_up'      # 1 on both tiers
curl -s https://zaal.subcult.tv/api/directory                             # through the tunnel, once Almaz serves it
```

While a streamer is live, `http://10.0.0.50:4700/hls/<name>.hang/index.m3u8` lists the source, 720p, 480p and 360p, and after they stop, `/api/vods?broadcast=<name>.hang` lists the recording.

What was checked on Kvant on 2026-12-05, with the test streamer `kvantcheck` publishing an ffmpeg test pattern over SRT from Kvant to `10.0.0.50:4710`:

- Sign-up, email confirmation from the mail file, the streamer role, a stream key, an invite link and a chat token, all through `http://10.0.0.50:4700/api`.
- The stream was listed in the directory; the transcoder, packager and recorder took every rendition.
- Headless Chromium on the watch page played it over LL-HLS (start-up 0.2 to 0.3 s, latency 2.5 to 3.0 s), and over MoQ through `relay.subcult.tv` at 10.0.0.50 once the page was granted local network access (latency 0.14 to 0.35 s).
- A chat message from the test account reached a guest connection through the front in 34 ms and was in history.
- A headless guest joined the Stage room from an invite, over UDP 7882; the mixer went on air while the guest was on camera and off air when they left, and the viewer stayed on MoQ.
- A 4-minute broadcast was recorded to R2, listed as a past broadcast, and played on `vod.html` at 1280×720.
- Both probe tiers played, and every metrics address answered.

Not checked: anything through the tunnel (the Almaz site was not installed yet), a real streamer's OBS, and a guest on another machine.

### Known problems

- **Chrome's Local Network Access.** The page comes from a public address (Cloudflare), and `relay.subcult.tv` resolves to `10.0.0.50` on the LAN. Chrome 156 blocks a public page from reaching a private address unless the viewer allows it, so LAN viewers get a permission prompt; if they refuse, or in a browser that cannot ask, the player falls back to LL-HLS after its timeout. Viewers outside the LAN reach the relay through Cloudflare and are not affected. WebRTC to LiveKit was not blocked. Accepted by the owner on 2026-12-06: the audience watches over the internet, so LAN viewers use LL-HLS.
- **Latency readings during the Stage mix** were about 26.9 s instead of under 1 s, and returned to normal when the mix ended. The picture played; the mix's catalog clock is probably off. Not investigated.
- **The transcoder's first rungs** logged about 300 warnings a second (`transcode fetch failed err=old`) from the recorder's first export of each rung, until the recorder restarted. Not seen again after that.

## Analytics

Almaz's Caddy adds Rybbit to every page of `zaal.subcult.tv` (the `rybbit_*` snippets in [zaal.Caddyfile](zaal.Caddyfile)), as site `c97ba037dff7` of the Rybbit on NUC: page views, web vitals, errors, clicks, copies and session replays. Pages loaded from Kvant directly, such as the mixer's compositor, do not load it.

Replays mask every input by default. Anything else that shows a secret takes its props from `secret()` in `web/src/components/secret.ts`: replays leave the element out, and a copy from it is not tracked. Today that is the stream key, the two-factor key, its QR code and the backup codes, and the Stage invite link. Addresses that carry a secret drop it as the page reads it: Stage invites (kept in the page's history entry for a reload) and emailed sign-in links. The one exception is a link that confirms a new email address, opened while signed out: it stays in the address, and only its signed-in owner can use it.

## Backup

`switch-tv-backup.timer` runs `backup.sh` at about 03:30. It keeps 14 nights in `/mnt/data2/backups/zaal` on Kvant and in `/mnt/impuls/backups/zaal` on Almaz, encrypted to the fleet's recovery key (the recipient of `kvant-deploy-backup`):

| File | Holds |
|---|---|
| `db/zaal-db-<time>.dump.age` | The database, without the rows of `qoe_events` |
| `config/zaal-config-<time>.tar.zst.age` | `/etc/switch-tv`: every setting and secret, the two-factor key included |

Not backed up: recordings and clips' video (in R2), playback statistics, and chat, whose history and bans are in NATS.

Almaz needs the directory once: `sudo install -d -o onnwee -g onnwee -m 700 /mnt/impuls/backups/zaal`.

To restore, with the recovery key at hand, put the settings back first, so `install.sh` keeps the two-factor key instead of making a new one:

```sh
age -d -i <recovery key> zaal-config-<time>.tar.zst.age | sudo tar --zstd -xpf - -C /etc
sudo systemctl stop switch-tv-control
sudo -u postgres dropdb --if-exists switchtv && sudo -u postgres createdb -O switchtv switchtv
age -d -i <recovery key> zaal-db-<time>.dump.age | sudo -u postgres pg_restore -d switchtv
sudo systemctl start switch-tv-control
```

On a new host, run `install.sh` after the first line: it makes the Postgres roles that the dump names.

## Roll back

```sh
sudo deploy/tv/rollback.sh            # PURGE=1 also drops the database, the secrets and the switchtv user
```

It stops and removes every unit above, the firewall rules, the binaries and the files in `/usr/local/lib/switch-tv` that this install added, the Postgres settings and the textfile directory's ACL. It leaves the relay, LiveKit, `/etc/switch-tv/relay-auth`, `/etc/switch-tv/stage` and `/etc/switch-tv/recorder/r2.env`, and Postgres 17 itself (`sudo apt-get purge postgresql-17` removes it).

On Almaz, restore `Caddyfile.before-switch-tv-<timestamp>`, delete `sites/tv.Caddyfile` and reload Caddy.
