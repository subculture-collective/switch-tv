# GStreamer 1.26 (Debian 13) with livekitwebrtcsrc and whipclientsink from
# gst-plugins-rs, which Debian does not package. Spike S7 only.
#   docker build -t s7-gst-livekit:0.14.5 spikes/s7-stage/gst
FROM debian:trixie-slim
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates curl git build-essential pkg-config libssl-dev \
    libgstreamer1.0-dev libgstreamer-plugins-base1.0-dev libgstreamer-plugins-bad1.0-dev \
    gstreamer1.0-tools gstreamer1.0-plugins-base gstreamer1.0-plugins-good \
    gstreamer1.0-plugins-bad gstreamer1.0-plugins-ugly gstreamer1.0-libav gstreamer1.0-nice \
    && rm -rf /var/lib/apt/lists/*
RUN curl -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain stable
ENV PATH=/root/.cargo/bin:$PATH
RUN git clone --depth 1 --branch 0.14.5 https://gitlab.freedesktop.org/gstreamer/gst-plugins-rs.git /src
WORKDIR /src
RUN cargo build --release -p gst-plugin-webrtc --features livekit \
    && cp target/release/libgstrswebrtc.so /usr/lib/x86_64-linux-gnu/gstreamer-1.0/ \
    && rm -rf target
