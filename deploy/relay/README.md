# Managed relay on Kvant

Issue #21. moq-relay runs on Kvant as a system service at `relay.subcult.tv`, with a Let's Encrypt certificate.

| Who | Path | Transport |
|---|---|---|
| LAN browsers | `relay.subcult.tv` resolves to `10.0.0.50` (Technitium on Almaz) | WebTransport on UDP 443, or the WebSocket fallback on TCP 443 |
| Everyone else | `relay.subcult.tv` resolves to Cloudflare, then the tunnel, Almaz Caddy and `10.0.0.50:4460` | WebSocket fallback only; Cloudflare's tunnel carries no UDP |

Anyone may watch. Publishing needs a token signed by the relay's key.

## Parts

| Part | Where |
|---|---|
| Relay | `switch-tv-relay.service`; config `/etc/switch-tv/relay.toml`; binaries in `/usr/local/lib/switch-tv/bin`, copied from `.tools/bin` |
| Auth server | `switch-tv-relay-auth.service` on `127.0.0.1:4440`; anonymous subscribe, token publish |
| Certificate | `switch-tv-relay-cert.timer` runs lego 5.7.0 twice a day. HTTP-01 challenges arrive through the tunnel at `10.0.0.50:4461`. Files in `/var/lib/switch-tv/acme/certificates/`; the relay reloads them by itself |
| Signing key | `/etc/switch-tv/relay-auth/signing.jwk` (root, 600) and `public.jwk` |
| Metrics | `127.0.0.1:9101` (`/metrics`, `/health`) |
| Caddy on Almaz | `relay.Caddyfile`, installed as `/srv/apps/management/config/caddy/sites/relay.Caddyfile` and imported at the end of the Caddyfile |
| Firewall on Kvant | UDP and TCP 443 from `10.0.0.0/24`; TCP 4460 and 4461 from `10.0.0.200` |

The relay runs the same moq-dev build as everything else (`scripts/install-moq.sh`), so protocol versions stay pinned together.

## Install or upgrade

```sh
scripts/install-moq.sh
sudo deploy/relay/install.sh
```

The script is idempotent. On first run it creates the `switch-relay` user and the signing key, and obtains the certificate before starting the relay.

## Publish

Sign a token for a broadcast prefix, then pass it as the `jwt` query parameter:

```sh
token=$(sudo /usr/local/lib/switch-tv/bin/moq auth sign \
  --key /etc/switch-tv/relay-auth/signing.jwk --publish live --ttl 720h)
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
