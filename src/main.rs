//! sky-karen command-line interface.
//!
//! Credentials come from the environment only (`OPENSKY_CLIENT_ID`,
//! `OPENSKY_CLIENT_SECRET`), never from flags, so the secret stays out of shell
//! history and process listings.

use std::fmt::Display;
use std::io::{self, Write};
use std::process::ExitCode;

use clap::{Parser, Subcommand, ValueEnum};
use jiff::Timestamp;
use sky_karen::core::{BoundingBox, Icao24};
use sky_karen::opensky::{
    Area, At, Bucket, Client, Credentials, Snapshot, StateVector, StatesQuery, Track,
};
use tracing_subscriber::EnvFilter;

#[derive(Parser)]
#[command(version, about = "Flight tracking")]
struct Cli {
    /// Log output format. Logs go to stderr; set the level with `RUST_LOG`.
    #[arg(long, value_enum, default_value_t = LogFormat::Text, global = true)]
    log_format: LogFormat,

    #[command(subcommand)]
    command: Command,
}

#[derive(Clone, Copy, ValueEnum)]
enum LogFormat {
    /// Human-readable lines.
    Text,
    /// One JSON object per event.
    Json,
}

#[derive(Subcommand)]
enum Command {
    /// Query the OpenSky Network API.
    #[command(subcommand)]
    Opensky(OpenSkyCommand),
}

#[derive(Subcommand)]
enum OpenSkyCommand {
    /// Print aircraft in a region (1 to 4 credits) or worldwide (4 credits).
    Snapshot {
        /// Region as south,west,north,east in degrees, e.g. 38,-77,43,-72.
        #[arg(long, value_parser = parse_bbox, allow_hyphen_values = true,
              required_unless_present = "global", conflicts_with = "global")]
        bbox: Option<BoundingBox>,

        /// Query the whole world instead of a region.
        #[arg(long)]
        global: bool,

        /// A moment within the last hour: Unix seconds or RFC 3339.
        #[arg(long, value_parser = parse_timestamp)]
        at: Option<Timestamp>,

        /// Print at most this many aircraft.
        #[arg(long)]
        limit: Option<usize>,
    },

    /// Print an aircraft's path on its current flight (4 credits).
    Track {
        /// ICAO 24-bit address as six hex digits, e.g. a4d849.
        icao24: Icao24,
    },
}

#[tokio::main]
async fn main() -> ExitCode {
    let cli = Cli::parse();
    init_logging(cli.log_format);

    match run(cli.command).await {
        Ok(()) => ExitCode::SUCCESS,
        // The reader went away (e.g. piped into `head`): not an error.
        Err(error)
            if error
                .downcast_ref::<io::Error>()
                .is_some_and(|e| e.kind() == io::ErrorKind::BrokenPipe) =>
        {
            ExitCode::SUCCESS
        }
        Err(error) => {
            eprintln!("error: {error}");
            let mut source = error.source();
            while let Some(cause) = source {
                eprintln!("  caused by: {cause}");
                source = cause.source();
            }
            ExitCode::FAILURE
        }
    }
}

async fn run(command: Command) -> Result<(), Box<dyn std::error::Error>> {
    let Command::Opensky(command) = command;
    let client = Client::new(credentials_from_env()?)?;
    let mut out = io::stdout().lock();

    match command {
        OpenSkyCommand::Snapshot {
            bbox,
            global: _,
            at,
            limit,
        } => {
            let query = StatesQuery {
                area: bbox.map_or(Area::Global, Area::Region),
                at: at.map_or(At::Latest, At::Time),
            };
            let snapshot = client.states(&query).await?;
            print_snapshot(
                &mut out,
                &snapshot,
                limit,
                client.remaining_credits(Bucket::States),
            )?;
        }
        OpenSkyCommand::Track { icao24 } => match client.live_track(icao24).await? {
            Some(track) => print_track(&mut out, &track, client.remaining_credits(Bucket::Tracks))?,
            None => writeln!(out, "No live track for {icao24}.")?,
        },
    }
    Ok(())
}

fn credentials_from_env() -> Result<Credentials, String> {
    let var = |name: &str| {
        std::env::var(name)
            .map_err(|_| format!("{name} is not set; add it to .env, or use `just run-prd`"))
    };
    Ok(Credentials::new(
        var("OPENSKY_CLIENT_ID")?,
        var("OPENSKY_CLIENT_SECRET")?,
    ))
}

fn init_logging(format: LogFormat) {
    let filter = EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("warn"));
    let logs = tracing_subscriber::fmt()
        .with_env_filter(filter)
        .with_writer(std::io::stderr);
    match format {
        LogFormat::Text => logs.init(),
        LogFormat::Json => logs.json().init(),
    }
}

fn parse_bbox(value: &str) -> Result<BoundingBox, String> {
    let edges: Vec<f64> = value
        .split(',')
        .map(|part| {
            part.trim()
                .parse::<f64>()
                .map_err(|e| format!("{part:?}: {e}"))
        })
        .collect::<Result<_, _>>()?;
    let [south, west, north, east] = edges[..] else {
        return Err("expected four numbers: south,west,north,east".to_owned());
    };
    BoundingBox::new(south, west, north, east).map_err(|e| e.to_string())
}

fn parse_timestamp(value: &str) -> Result<Timestamp, String> {
    match value.parse::<i64>() {
        Ok(seconds) => Timestamp::from_second(seconds).map_err(|e| e.to_string()),
        Err(_) => value.parse::<Timestamp>().map_err(|e| e.to_string()),
    }
}

fn print_snapshot(
    out: &mut impl Write,
    snapshot: &Snapshot,
    limit: Option<usize>,
    credits: Option<u32>,
) -> io::Result<()> {
    writeln!(
        out,
        "{} aircraft at {} (states credits remaining: {})",
        snapshot.states.len(),
        snapshot.time,
        or_dash(credits),
    )?;
    writeln!(
        out,
        "{:<6}  {:<8}  {:>9}  {:>10}  {:>7}  {:>7}  {:>4}  {:<6}  {:<4}",
        "ICAO24", "CALLSIGN", "LAT", "LON", "ALT m", "GS m/s", "TRK", "GROUND", "SQWK"
    )?;
    let shown = limit.unwrap_or(usize::MAX);
    for state in snapshot.states.iter().take(shown) {
        print_state(out, state)?;
    }
    if snapshot.states.len() > shown {
        writeln!(out, "… {} more", snapshot.states.len() - shown)?;
    }
    Ok(())
}

fn print_state(out: &mut impl Write, state: &StateVector) -> io::Result<()> {
    let (lat, lon) = state.position.map_or((String::new(), String::new()), |p| {
        (
            format!("{:.4}", p.latitude.degrees()),
            format!("{:.4}", p.longitude.degrees()),
        )
    });
    writeln!(
        out,
        "{:<6}  {:<8}  {:>9}  {:>10}  {:>7}  {:>7}  {:>4}  {:<6}  {:<4}",
        state.icao24,
        or_dash(state.callsign.as_ref()),
        lat,
        lon,
        or_dash(state.barometric_altitude.map(|m| format!("{:.0}", m.0))),
        or_dash(state.ground_speed.map(|v| format!("{:.0}", v.0))),
        or_dash(state.true_track.map(|h| format!("{:.0}", h.degrees()))),
        if state.on_ground { "yes" } else { "no" },
        or_dash(state.squawk),
    )
}

fn print_track(out: &mut impl Write, track: &Track, credits: Option<u32>) -> io::Result<()> {
    writeln!(
        out,
        "{} {} from {} to {}: {} waypoints (tracks credits remaining: {})",
        track.icao24,
        or_dash(track.callsign.as_ref()),
        track.started_at,
        track.ended_at,
        track.waypoints.len(),
        or_dash(credits),
    )?;
    for waypoint in &track.waypoints {
        writeln!(
            out,
            "{}  {:>20}  {:>7}  {:>4}  {}",
            waypoint.time,
            or_dash(waypoint.position),
            or_dash(waypoint.barometric_altitude.map(|m| format!("{:.0}", m.0))),
            or_dash(waypoint.true_track.map(|h| format!("{:.0}", h.degrees()))),
            if waypoint.on_ground { "ground" } else { "air" },
        )?;
    }
    Ok(())
}

fn or_dash(value: Option<impl Display>) -> String {
    value.map_or_else(|| "-".to_owned(), |v| v.to_string())
}
