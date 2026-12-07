# Zaal website

The product site and user docs for Zaal (switch-tv), as static HTML with no build step and no backend. It is served at <https://zaal.subcult.tv> by the web front in [deploy/tv](../deploy/tv/README.md), beside the app: the site answers `/`, `/docs/` and its own files, and the app keeps its pages (`directory.html`, `account.html` and the rest), `/?broadcast=` for the watch page, `/api`, chat and `/hls`. `install.sh` copies this folder, without this README, to `/usr/local/lib/switch-tv/web/site`.

## Preview

```sh
python3 -m http.server 18790 --bind 127.0.0.1 --directory site
```

Open `http://127.0.0.1:18790/`, `/docs/` and `/nope` (the 404 page only shows through the web front; locally the server's own 404 appears). Links to app pages such as `directory.html` work only on the deployed site.

## Keeping it accurate

Every fact on the pages comes from this repository at `03ff4e3` and from claims C-SWITCHTV-01 to 07 in the SUBCULT Studio claims register:

| Fact | Source |
| --- | --- |
| MoQ first, LL-HLS fallback, latency targets | `README.md`, `docs/architecture-plan.md`, `web/player/README.md` |
| Chat held to the frame, 15 s cap | `web/chat/README.md` |
| Moderation (delete, time-out, ban, slow mode) | `deploy/chat/README.md` |
| Sign-up fields, passkeys | `control/README.md` |
| Stream keys, WHIP/SRT/RTMP, OBS settings, refusal codes | `services/ingest/README.md` |
| Five front-row seats, 30 s lease, two per address | `control/README.md`, `control/auth/frontrow.go` |
| Stage room limit of 10 | `deploy/stage/README.md` |
| Past broadcasts with chat | `services/recorder/README.md`, `web/vod.html` |
| `make dev` and its requirements | `README.md` |
| Channels set up per streamer on SUBCULT's instance | `deploy/tv/` (per-stream ports) |

The two-seat chat demo in `app.js` is a browser mock-up, labelled as one on the page. Its delays are the design targets, not measurements.

## Brand

The marks, favicon, icons, `assets/og.png` and the fonts come from `studio/brands/zaal` in `subcult-tv` (pack pending owner review). Fonts are Gabarito and Sometype Mono, subset to Latin WOFF2, with their OFL texts in `fonts/`. Colours are the pack's tokens, mapped in `style.css`: light by default, dark from the system setting, and Violet when the viewer picks it in the theme switch (kept in `localStorage` as `zaal-theme`).

Support links go to `https://subcult.tv/support`, per `studio/content/patreon/support-redesign-2026-10/site-guidelines.md`: one support block on the front page and a quiet footer link, no prices or tiers, and no ask on the error page.
