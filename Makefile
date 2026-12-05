# Ingest streams as <name>.hang:<srt-port>:<whip-port>, separated by spaces.
STREAMS ?= live.hang:4481:4482

.PHONY: dev ingest chat check check-rust check-go check-web e2e fmt

# Web dependencies, reinstalled when the lockfile changes.
web_deps = web/node_modules/.package-lock.json

$(web_deps): web/package.json web/package-lock.json
	cd web && npm ci

dev: $(web_deps)
	scripts/install-moq.sh
	scripts/dev.sh

# Ingest listeners for the relay `make dev` runs. See services/ingest/README.md.
ingest:
	scripts/install-moq.sh
	services/ingest/ingest.sh $(STREAMS)

# NATS, the chat service and one Centrifugo gateway. See deploy/chat/README.md.
chat:
	scripts/install-chat.sh
	deploy/chat/dev.sh

check: check-rust check-go check-web

check-rust:
	cd services && cargo fmt --all --check
	cd services && cargo clippy --workspace --all-targets --locked -- -D warnings
	cd services && cargo test --workspace --locked

check-go:
	scripts/install-chat.sh
	cd control && unformatted="$$(gofmt -l .)" && { [ -z "$$unformatted" ] || { echo "gofmt needed: $$unformatted"; exit 1; }; }
	cd control && go vet ./...
	cd control && go test ./...

check-web: $(web_deps)
	cd web && npm run lint
	cd web && npm test

e2e: $(web_deps)
	scripts/install-moq.sh
	scripts/install-chat.sh
	cd web && npx playwright install chromium
	cd web && npm run e2e

fmt: $(web_deps)
	cd services && cargo fmt --all
	cd control && gofmt -w .
	cd web && npm run format
