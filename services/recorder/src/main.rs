//! Records every rendition of live streams to S3-compatible object storage as
//! CMAF segments with an index of their capture times. Each rendition is copied
//! from the relay, not encoded again. See ../README.md.

mod catalog;
mod mp4;
mod record;
mod s3;

use std::process::ExitCode;
use std::sync::Arc;
use std::time::Duration;

use tokio::signal::unix::{SignalKind, signal};
use tokio::sync::watch;

use record::{App, Config, Stream};

/// How long the recorder waits, once asked to stop, for every rendition to
/// upload what it holds.
const DRAIN: Duration = Duration::from_secs(30);

fn read() -> Result<(Config, s3::Store), String> {
    let var = |name: &str, fallback: &str| std::env::var(name).unwrap_or(fallback.to_owned());
    let required = |name: &str| {
        std::env::var(name)
            .ok()
            .filter(|value| !value.is_empty())
            .ok_or(format!("{name} is not set"))
    };
    let mut streams = std::env::args()
        .skip(1)
        .map(|arg| parse_stream(&arg))
        .collect::<Result<Vec<_>, _>>()?;
    if streams.is_empty() {
        streams.push(parse_stream("live.hang")?);
    }
    let segment = var("RECORD_SEGMENT", "4s");
    let segment = humantime::parse_duration(&segment)
        .ok()
        .filter(|segment| !segment.is_zero())
        .ok_or(format!("RECORD_SEGMENT is not a duration: {segment}"))?;
    let mut prefix = var("RECORD_PREFIX", "");
    if !prefix.is_empty() && !prefix.ends_with('/') {
        prefix.push('/');
    }
    let store = s3::Store::new(
        &required("RECORD_S3_ENDPOINT")?,
        &required("RECORD_S3_BUCKET")?,
        &var("RECORD_S3_REGION", "auto"),
        &required("AWS_ACCESS_KEY_ID")?,
        &required("AWS_SECRET_ACCESS_KEY")?,
    )?;
    let config = Config {
        relay_url: var("RELAY_URL", "http://127.0.0.1:4480"),
        moq: var("MOQ_BIN", ".tools/bin/moq").into(),
        prefix,
        segment,
        streams,
    };
    Ok((config, store))
}

/// `<name>.hang` or `<name>.hang:source-only`, as services/transcode takes them.
fn parse_stream(arg: &str) -> Result<Stream, String> {
    let (name, source_only) = match arg.strip_suffix(":source-only") {
        Some(name) => (name, true),
        None => (arg, false),
    };
    // The name becomes part of object keys.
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

#[tokio::main]
async fn main() -> ExitCode {
    match run().await {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("recorder: {error}");
            ExitCode::FAILURE
        }
    }
}

async fn run() -> Result<(), String> {
    let (config, store) = read()?;
    let mut terminate = signal(SignalKind::terminate()).map_err(|e| e.to_string())?;
    let mut interrupt = signal(SignalKind::interrupt()).map_err(|e| e.to_string())?;
    let mut hangup = signal(SignalKind::hangup()).map_err(|e| e.to_string())?;
    let (stop, stopping) = watch::channel(false);
    let app = Arc::new(App {
        config,
        store,
        stop: stopping,
    });
    let mut supervisors = Vec::new();
    for index in 0..app.config.streams.len() {
        println!("recorder: recording {}", app.config.streams[index].name);
        supervisors.push(tokio::spawn(record::supervise(app.clone(), index)));
    }
    tokio::select! {
        _ = terminate.recv() => {}
        _ = interrupt.recv() => {}
        _ = hangup.recv() => {}
    }
    // Every rendition closes its segment early and uploads it with its index.
    let _ = stop.send(true);
    let drained = tokio::time::timeout(DRAIN, async {
        for supervisor in supervisors {
            let _ = supervisor.await;
        }
    })
    .await;
    drained.map_err(|_| format!("stopped before every upload finished ({DRAIN:?})"))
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
