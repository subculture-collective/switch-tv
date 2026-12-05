//! Serves live streams as LL-HLS. Each rendition is copied, not re-encoded, from
//! the relay into MediaMTX; the packager adds the multivariant playlist over
//! them and puts their timestamps on MoQ's capture clock. See ../README.md.

mod catalog;
mod hls;
mod mp4;
mod origin;
mod pipeline;

use std::net::SocketAddr;
use std::path::PathBuf;
use std::process::{ExitCode, Stdio};
use std::sync::Arc;
use std::time::Duration;

use tokio::io::AsyncReadExt;
use tokio::process::Command;
use tokio::signal::unix::{SignalKind, signal};

const MEDIAMTX_CONFIG: &str = include_str!("../mediamtx.yml");

pub struct Stream {
    pub name: String,
    /// Gets no ladder, so nothing waits for one.
    pub source_only: bool,
}

pub struct Config {
    pub relay_url: String,
    pub listen: SocketAddr,
    pub mediamtx_hls: u16,
    pub mediamtx_srt: u16,
    pub moq: PathBuf,
    pub mediamtx: PathBuf,
    pub streams: Vec<Stream>,
}

impl Config {
    fn read() -> Result<Self, String> {
        let var = |name: &str, fallback: &str| std::env::var(name).unwrap_or(fallback.to_owned());
        let port = |name: &str, fallback: &str| {
            let value = var(name, fallback);
            value
                .parse::<u16>()
                .map_err(|_| format!("{name} is not a port: {value}"))
        };
        let listen = var("HLS_LISTEN", "127.0.0.1:4470");
        let mut streams = std::env::args()
            .skip(1)
            .map(|arg| parse_stream(&arg))
            .collect::<Result<Vec<_>, _>>()?;
        if streams.is_empty() {
            streams.push(parse_stream("live.hang")?);
        }
        Ok(Self {
            relay_url: var("RELAY_URL", "http://127.0.0.1:4480"),
            listen: listen
                .parse()
                .map_err(|_| format!("HLS_LISTEN is not an address: {listen}"))?,
            mediamtx_hls: port("MEDIAMTX_HLS_PORT", "4471")?,
            mediamtx_srt: port("MEDIAMTX_SRT_PORT", "4472")?,
            moq: var("MOQ_BIN", ".tools/bin/moq").into(),
            mediamtx: var("MEDIAMTX_BIN", ".tools/bin/mediamtx").into(),
            streams,
        })
    }
}

/// `<name>.hang` or `<name>.hang:source-only`, as services/transcode takes them.
fn parse_stream(arg: &str) -> Result<Stream, String> {
    let (name, source_only) = match arg.strip_suffix(":source-only") {
        Some(name) => (name, true),
        None => (arg, false),
    };
    // The name becomes part of URLs and MediaMTX path names.
    let valid = switch_tv_media::is_hang_broadcast(name)
        && name.split('/').all(|part| !matches!(part, "" | "." | ".."))
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "_-./".contains(c));
    if !valid {
        return Err(format!(
            "want <name>.hang or <name>.hang:source-only, got '{arg}'"
        ));
    }
    Ok(Stream {
        name: name.to_owned(),
        source_only,
    })
}

/// A secret for this run: only requests carrying it read MediaMTX without the
/// cookie sessions it gives browsers.
async fn secret() -> std::io::Result<String> {
    let mut bytes = [0; 16];
    tokio::fs::File::open("/dev/urandom")
        .await?
        .read_exact(&mut bytes)
        .await?;
    Ok(bytes.iter().map(|byte| format!("{byte:02x}")).collect())
}

#[tokio::main]
async fn main() -> ExitCode {
    match run().await {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("packager: {error}");
            ExitCode::FAILURE
        }
    }
}

async fn run() -> Result<(), String> {
    let config = Config::read()?;
    let secret = secret().await.map_err(|e| format!("/dev/urandom: {e}"))?;
    let mut terminate = signal(SignalKind::terminate()).map_err(|e| e.to_string())?;
    let mut interrupt = signal(SignalKind::interrupt()).map_err(|e| e.to_string())?;
    let mut hangup = signal(SignalKind::hangup()).map_err(|e| e.to_string())?;

    let listener = tokio::net::TcpListener::bind(config.listen)
        .await
        .map_err(|e| format!("listen on {}: {e}", config.listen))?;

    let settings =
        std::env::temp_dir().join(format!("switch-tv-mediamtx-{}.yml", std::process::id()));
    tokio::fs::write(&settings, MEDIAMTX_CONFIG)
        .await
        .map_err(|e| format!("write {}: {e}", settings.display()))?;
    let mut mediamtx = Command::new(&config.mediamtx)
        .arg(&settings)
        .env(
            "MTX_HLSADDRESS",
            format!("127.0.0.1:{}", config.mediamtx_hls),
        )
        .env(
            "MTX_SRTADDRESS",
            format!("127.0.0.1:{}", config.mediamtx_srt),
        )
        .env("MTX_HLSCDNSECRET", &secret)
        // Its playlist dates are then written in UTC.
        .env("TZ", "UTC")
        .stdin(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| format!("start {}: {e}", config.mediamtx.display()))?;

    let app = Arc::new(origin::App::new(config, secret));
    let ready = async {
        while !app.mediamtx_listens().await {
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    };
    tokio::select! {
        () = ready => {}
        status = mediamtx.wait() => return Err(format!("MediaMTX exited: {status:?}")),
    }
    let _ = tokio::fs::remove_file(&settings).await;

    for index in 0..app.config.streams.len() {
        tokio::spawn(pipeline::supervise(app.clone(), index));
        println!(
            "packager: {name}  LL-HLS http://{listen}/{name}/index.m3u8",
            name = app.config.streams[index].name,
            listen = app.config.listen,
        );
    }

    // Returning drops every task, and with it every child process.
    tokio::select! {
        served = axum::serve(listener, origin::router(app.clone())) => {
            served.map_err(|e| e.to_string())
        }
        status = mediamtx.wait() => Err(format!("MediaMTX exited: {status:?}")),
        _ = terminate.recv() => Ok(()),
        _ = interrupt.recv() => Ok(()),
        _ = hangup.recv() => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn takes_streams_as_the_transcoder_does() {
        let stream = parse_stream("room/alice.hang:source-only").unwrap();
        assert_eq!(stream.name, "room/alice.hang");
        assert!(stream.source_only);
        assert!(!parse_stream("a.hang").unwrap().source_only);
        for refused in ["a.hang:4481:4482", "a", "../a.hang", "a b.hang", "/a.hang"] {
            assert!(parse_stream(refused).is_err(), "{refused}");
        }
    }
}
