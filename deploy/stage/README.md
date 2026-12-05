# Stage rooms on Kvant

Issue #62. One `livekit-server` 1.13.11 process on Kvant, single node, no Redis, as spike S7 chose ([spikes/s7-stage](../../spikes/s7-stage/README.md)). A streamer opens a room on the stage page (`/stage.html`) and sends guests an invite link; the control plane hands out the join tokens ([control](../../control/README.md#stage)). Nothing here is installed yet: the owner runs the steps below.

| Who | Path |
|---|---|
| Signalling | `wss://stage.subcult.tv` → Cloudflare tunnel → Caddy on Almaz → `10.0.0.50:7880` |
| Media | Browsers straight to `10.0.0.50`: UDP 7882, or TCP 7881 when UDP is blocked |

Media goes straight to Kvant's LAN address, so only guests on the LAN can join. Guests outside it need a forwarded port or TURN, which is a later decision.

## Parts

| Part | Where |
|---|---|
| Server | `switch-tv-stage.service`, a dynamic user; binary `/usr/local/lib/switch-tv/bin/livekit-server`, copied from `.tools/bin` |
| Config | `livekit.yaml`, installed as `/etc/switch-tv/stage/livekit.yaml`: signalling on `10.0.0.50:7880`, media on `enp7s0` and `10.0.0.50` only, at most 10 participants a room, front-row viewers included |
| API key and secret | `/etc/switch-tv/stage/keys.yaml` (root, 600), key `switch-tv`, made on first install. systemd hands it to the service as a credential |
| Caddy on Almaz | `stage.Caddyfile`, installed as `/srv/apps/management/config/caddy/sites/stage.Caddyfile` |
| Firewall on Kvant | TCP 7880 from `10.0.0.200`; UDP 7882 and TCP 7881 from `10.0.0.0/24` |

`rtc.tcp_port` (7881) listens on every address whatever `bind_addresses` says, so the firewall is what keeps it to the LAN. The UDP buffers LiveKit wants are already raised to 8 MiB by `/etc/sysctl.d/60-moq.conf` from the relay.

## Install

On Kvant, from a checkout of `main`:

```sh
scripts/install-livekit.sh
sudo deploy/stage/install.sh
```

The script is idempotent: an upgrade reruns both lines.

Open the ports to the LAN only:

```sh
sudo ufw allow proto tcp from 10.0.0.200 to 10.0.0.50 port 7880
sudo ufw allow proto udp from 10.0.0.0/24 to 10.0.0.50 port 7882
sudo ufw allow proto tcp from 10.0.0.0/24 to 10.0.0.50 port 7881
```

TLS for signalling, as for the relay's WebSocket fallback:

1. On Almaz, copy `stage.Caddyfile` to `/srv/apps/management/config/caddy/sites/stage.Caddyfile`, keep a copy of the Caddyfile as `Caddyfile.before-switch-stage-<timestamp>`, import the new site at its end and reload Caddy.
2. Add the public hostname `stage.subcult.tv` to the Cloudflare tunnel, pointing at Almaz Caddy as `relay.subcult.tv` does.

Give the control plane the server and its secret. controld has no production unit yet; when it runs, its environment needs:

```sh
LIVEKIT_URL=wss://stage.subcult.tv
LIVEKIT_API_KEY=switch-tv
LIVEKIT_API_SECRET=<the value after "switch-tv: " in /etc/switch-tv/stage/keys.yaml>
```

Copy the secret from file to file, for example `sudo cut -d' ' -f2 /etc/switch-tv/stage/keys.yaml` into an environment file of mode 600; do not paste it into a terminal or a chat.

Record the service, the three firewall rules, the Caddy site and the rollback in Machinum's Kvant briefing (`10-inventory/Host Briefings/kvant.md`), with the date and the checks below.

## Check

```sh
systemctl status switch-tv-stage.service
ss -lntup | grep livekit                    # 10.0.0.50:7880 and 10.0.0.50:7882; 7881 on every address
curl -s http://10.0.0.50:7880/              # OK, from Almaz
curl -s https://stage.subcult.tv/           # OK, through the tunnel
```

Then, as a streamer, open `/stage.html`, join, make an invite link and open it on two other LAN machines. Each should see and hear the others. A link with its last character changed should be refused.

## Measure guest-to-guest delay on the LAN

The e2e test (`web/e2e/stage.spec.ts`) measured it on loopback only. On the LAN, the acceptance criterion is under 300 ms. One way that needs no code: show a millisecond clock (such as a phone's stopwatch) to guest A's camera, put it beside guest B's screen, and photograph both. The difference between the clock and its picture on B's screen is glass to glass, camera and display included, so it overstates the network part. Take ten photos and record the median in #62. `chrome://webrtc-internals` on guest B shows the round-trip time and the jitter buffer delay of each incoming stream, for comparison.

## Roll back

```sh
sudo systemctl disable --now switch-tv-stage.service
sudo rm /etc/systemd/system/switch-tv-stage.service && sudo systemctl daemon-reload
sudo ufw delete allow proto tcp from 10.0.0.200 to 10.0.0.50 port 7880
sudo ufw delete allow proto udp from 10.0.0.0/24 to 10.0.0.50 port 7882
sudo ufw delete allow proto tcp from 10.0.0.0/24 to 10.0.0.50 port 7881
```

On Almaz, restore `Caddyfile.before-switch-stage-<timestamp>`, delete `sites/stage.Caddyfile` and reload Caddy. Remove `stage.subcult.tv` from the tunnel. `/etc/switch-tv/stage` can stay; it holds only the config and the key.

## The mix

While guests are on camera, [services/mixer](../../services/mixer/README.md) mixes the room into the stream's broadcast through a mix port on the ingest; the streamer's own feed returns when they leave (#66). It is not installed on Kvant yet: it needs a unit for the mixer and a built web app that serves `compositor.html`.

## Run locally

`make stage` runs LiveKit on `127.0.0.1:4473` (signalling) and 4474 (UDP media) with the development key `devkey` and the secret from `scripts/stage-secret.sh`. `make control` gives controld the same key and `LIVEKIT_URL=ws://127.0.0.1:4473`. With `make dev` running too, open <http://localhost:5180/stage.html> as a streamer.
