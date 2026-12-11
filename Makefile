# Ingest streams as <name>.hang:<srt-port>:<whip-port>[:<rtmp-port>], separated by spaces.
STREAMS ?= live.hang:4481:4482:4479
# Streams to transcode. <name>.hang:source-only publishes no ladder for one.
TRANSCODE_STREAMS ?= live.hang
# Streams to serve as LL-HLS too, marked the same way.
HLS_STREAMS ?= $(TRANSCODE_STREAMS)
# Streams to record, marked the same way.
RECORD_STREAMS ?= $(TRANSCODE_STREAMS)
# Streams whose Stage room is mixed in, as <name>.hang:<mix-port>; give the same
# mix port as the fifth field in STREAMS.
MIX_STREAMS ?= live.hang:4478

.PHONY: dev ingest chat control stage mix transcode packager record check check-rust check-go check-transcode check-mixer check-web check-load e2e e2e-transcode e2e-record load load-chat probe-alert fmt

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

# Postgres and controld, the account API. See control/README.md.
control:
	deploy/control/dev.sh

# LiveKit for Stage rooms, on loopback. See deploy/stage/README.md.
stage:
	scripts/install-livekit.sh
	deploy/stage/dev.sh

# The Stage mix into each stream's broadcast. See services/mixer/README.md.
mix: $(web_deps)
	cd web && npx --no-install playwright install chromium
	node services/mixer/mixer.mjs $(MIX_STREAMS)

# Rendition ladders on the same relay. See services/transcode/README.md.
transcode:
	scripts/install-moq.sh
	services/transcode/transcode.sh $(TRANSCODE_STREAMS)

# LL-HLS of the same streams. See services/packager/README.md.
packager:
	scripts/install-moq.sh
	scripts/install-mediamtx.sh
	services/packager/packager.sh $(HLS_STREAMS)

# Every rendition to an S3-compatible bucket; needs RECORD_S3_* set. See
# services/recorder/README.md.
record:
	scripts/install-moq.sh
	services/recorder/recorder.sh $(RECORD_STREAMS)

check: check-rust check-go check-transcode check-mixer check-web check-load

check-rust:
	cd services && cargo fmt --all --check
	cd services && cargo clippy --workspace --all-targets --locked -- -D warnings
	cd services && cargo test --workspace --locked

# The dashboard test reads deploy/monitoring, outside the Go module, so a cached
# result of it could be stale.
check-go:
	scripts/install-chat.sh
	cd control && unformatted="$$(gofmt -l .)" && { [ -z "$$unformatted" ] || { echo "gofmt needed: $$unformatted"; exit 1; }; }
	cd control && go vet ./...
	cd control && go test ./...
	cd control && go test -count=1 -run '^TestDashboard' ./qoe

check-transcode:
	node --test services/transcode/transcode.test.mjs

check-mixer: $(web_deps)
	cd web && npx --no-install biome ci ../services/mixer
	node --test services/mixer/mixer.test.mjs

check-web: $(web_deps)
	cd web && npm run lint
	cd web && npm test
	cd web && npm run budget

check-load: $(web_deps)
	cd web && npx --no-install biome ci ../tools/load ../deploy/probe
	node --test tools/load/load.test.mjs deploy/probe/probe.test.mjs
	cd tools/load/viewer && cargo fmt --check
	cd tools/load/viewer && cargo clippy --all-targets --locked -- -D warnings
	cd tools/load/viewer && cargo test --locked

e2e: $(web_deps)
	scripts/install-moq.sh
	scripts/install-mediamtx.sh
	scripts/install-chat.sh
	scripts/install-livekit.sh
	scripts/install-garage.sh
	cd services && cargo build --release --locked -p switch-tv-packager -p switch-tv-recorder
	cd web && npx playwright install chromium
	cd web && npm run e2e

# 50 chat messages a second to 1,000 connections for a minute. See deploy/chat/README.md.
# Synthetic viewers on a local stack of its own, with a report. See tools/load/README.md.
LOAD_ARGS ?=
load: $(web_deps)
	scripts/install-moq.sh
	scripts/install-mediamtx.sh
	cd web && npx --no-install playwright install chromium
	cd tools/load/viewer && cargo build --release --locked
	node tools/load/load.mjs $(LOAD_ARGS)

# Stops a local test stream and waits for the probe's alert to fire (about 15
# minutes; needs Docker). See deploy/monitoring/README.md.
probe-alert: $(web_deps)
	scripts/install-moq.sh
	scripts/install-mediamtx.sh
	cd tools/load/viewer && cargo build --release --locked
	node deploy/probe/alert-test.mjs

load-chat:
	scripts/install-chat.sh
	cd control && CHAT_LOAD=1 go test -count=1 -run '^TestLoad$$' -v ./chat

# The real ladder, checked through the moq CLI. Needs a hardware H.264 encoder.
e2e-transcode:
	scripts/install-moq.sh
	node --test services/transcode/ladder.e2e.mjs

# A 60 s broadcast recorded to a local Garage through two recorder restarts.
e2e-record:
	scripts/install-moq.sh
	scripts/install-garage.sh
	node --test services/recorder/record.e2e.mjs

fmt: $(web_deps)
	cd services && cargo fmt --all
	cd tools/load/viewer && cargo fmt
	cd control && gofmt -w .
	cd web && npm run format && npx --no-install biome check --write ../tools/load ../deploy/probe
