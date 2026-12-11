# Managed relay on Kvant

Issue #21. moq-relay runs on Kvant as a system service at `relay.subcult.tv`, with a Let's Encrypt certificate.

| Who | Path | Transport |
|---|---|---|
| LAN browsers | `relay.subcult.tv` resolves to `10.0.0.50` (Technitium on Almaz) | WebTransport on UDP 443, or the WebSocket fallback on TCP 443 |
| Everyone else | `relay.subcult.tv` resolves to Cloudflare, then the tunnel, Almaz Caddy and `10.0.0.50:4460` | WebSocket fallback only; Cloudflare's tunnel carries no UDP |

Watching and publishing both need a token signed by the relay's key (issue #26).
Viewers get a token for one broadcast from the control plane's session endpoint
(`GET /api/session`, [control](../../control/README.md#relay-sessions)); it lasts
at most 10 minutes and the player renews it. Publishers get a token for their
own broadcast.

## Parts

| Part | Where |
|---|---|
| Relay | `switch-tv-relay.service`; config `/etc/switch-tv/relay.toml`; binaries in `/usr/local/lib/switch-tv/bin`, copied from `.tools/bin` |
| Auth server | `switch-tv-relay-auth.service` on `127.0.0.1:4440`; tokens only, nothing anonymous |
| Certificate | `switch-tv-relay-cert.timer` runs lego 5.7.0 twice a day. HTTP-01 challenges arrive through the tunnel at `10.0.0.50:4461`. Files in `/var/lib/switch-tv/acme/certificates/`; the relay reloads them by itself |
| Signing key | `/etc/switch-tv/relay-auth/signing.jwk` (root, 600) and `public.jwk` |
| Metrics | `100.89.86.53:9101` (`/metrics`, `/health`), Kvant's tailnet address, which the firewall keeps closed ([deploy/monitoring](../monitoring/README.md)) |
| Caddy on Almaz | `relay.Caddyfile`, installed as `/srv/apps/management/config/caddy/sites/relay.Caddyfile` and imported at the end of the Caddyfile |
| Firewall on Kvant | UDP and TCP 443 from `10.0.0.0/24`; TCP 4460 and 4461 from `10.0.0.200` |

The relay runs the same moq-dev build as everything else (`scripts/install-moq.sh`), so protocol versions stay pinned together.

## Install or upgrade

```sh
scripts/install-moq.sh
sudo deploy/relay/install.sh
```

The script is idempotent. On first run it creates the `switch-relay` user and the signing key, and obtains the certificate before starting the relay.

## Apply the token requirement (#26)

Until the relay runs the units from #26 it lets anyone watch. To require tokens:

```sh
git pull                      # main with #26 merged
scripts/install-moq.sh
sudo deploy/relay/install.sh  # installs the new auth unit and restarts both services
```

Check that an anonymous viewer is refused and a signed one is served
(`test.hang` stands for any live broadcast):

```sh
moq --connect https://relay.subcult.tv/ --broadcast test.hang fetch catalog.json   # fails
token=$(sudo /usr/local/lib/switch-tv/bin/moq auth sign \
  --key /etc/switch-tv/relay-auth/signing.jwk --subscribe test.hang --ttl 5m)
moq --connect "https://relay.subcult.tv/?jwt=$token" --broadcast test.hang fetch catalog.json
```

After this, the watch page plays only when its control plane hands out tokens:
run `controld` with `RELAY_SIGNING_KEY=/etc/switch-tv/relay-auth/signing.jwk` and
`RELAY_URL=https://relay.subcult.tv`, as a user that can read the key, and build
the web app with `VITE_SESSION_URL=/api/session`. Publishers that used a prefix
token (`--publish live`) keep working until it expires.

To allow anonymous watching again, add `--public-subscribe ""` back to
`ExecStart` in `/etc/systemd/system/switch-tv-relay-auth.service`, then
`sudo systemctl daemon-reload && sudo systemctl restart switch-tv-relay-auth.service`.

## Publish

Sign a token for the broadcast, then pass it as the `jwt` query parameter. The
ingest gateway does this for each stream when given `RELAY_SIGNING_KEY`
([services/ingest](../../services/ingest/README.md#stream-keys)).

```sh
token=$(sudo /usr/local/lib/switch-tv/bin/moq auth sign \
  --key /etc/switch-tv/relay-auth/signing.jwk --publish live/test.hang --ttl 720h)
moq --connect "https://relay.subcult.tv/?jwt=$token" --broadcast live/test.hang import ...
```

Keep tokens out of shell history and logs.

## Check

```sh
ss -lntup | grep -E '10.0.0.50:(443|4460|4461)'     # LAN address only
curl -s https://relay.subcult.tv/certificate.sha256   # through the tunnel
curl -s --resolve relay.subcult.tv:443:10.0.0.50 https://relay.subcult.tv/certificate.sha256  # direct, trusted certificate
```

## Roll back

```sh
sudo systemctl disable --now switch-tv-relay.service switch-tv-relay-auth.service switch-tv-relay-cert.timer
sudo ufw delete allow proto udp from 10.0.0.0/24 to 10.0.0.50 port 443
sudo ufw delete allow proto tcp from 10.0.0.0/24 to 10.0.0.50 port 443
sudo ufw delete allow proto tcp from 10.0.0.200 to 10.0.0.50 port 4460,4461
```

On Almaz, restore `Caddyfile.before-switch-relay-<timestamp>` from the Caddy config directory, delete `sites/relay.Caddyfile` and reload Caddy. Remove the `relay.subcult.tv` record from Technitium.
