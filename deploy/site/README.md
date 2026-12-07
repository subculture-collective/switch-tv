# Product site deploy

The [product site](../../site/README.md) at `zaal.subcult.tv`, served by nginx in a read-only container, modeled on Pult's. Not deployed yet: deploying needs the owner's approval of the brand pack for website use and a change to Almaz's shared Caddy.

```sh
docker build -f deploy/site/Dockerfile -t zaal-site:$(git rev-parse --short HEAD) .
ZAAL_SITE_IMAGE=zaal-site:$(git rev-parse --short HEAD) ZAAL_SITE_REVISION=$(git rev-parse HEAD) \
  docker compose -f deploy/site/compose.yml up -d
```

`zaal.Caddyfile` is the site block for the shared Caddy, which reaches the container on the external `projects` network. The app itself (`tv.subcult.tv`) is a separate deployment in [deploy/tv](../tv/).
