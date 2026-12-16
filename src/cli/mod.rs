//! Command-line interface: argument parsing and command dispatch.

mod output;

use std::io::{self, Write};

use clap::{Parser, Subcommand};
use jiff::Timestamp;
use sky_karen::App;
use sky_karen::core::{BoundingBox, Icao24};
use sky_karen::opensky::{Area, At, Bucket, StatesQuery};

#[derive(Parser)]
#[command(version, about = "Flight tracking")]
pub(super) struct Cli {
    #[command(subcommand)]
    command: Command,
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

impl Cli {
    /// Runs the chosen command against the constructed application.
    pub(super) async fn run(self, app: &App) -> Result<(), Box<dyn std::error::Error>> {
        let Command::Opensky(command) = self.command;
        let client = &app.opensky;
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
                output::print_snapshot(
                    &mut out,
                    &snapshot,
                    limit,
                    client.remaining_credits(Bucket::States),
                )?;
            }
            OpenSkyCommand::Track { icao24 } => match client.live_track(icao24).await? {
                Some(track) => {
                    output::print_track(
                        &mut out,
                        &track,
                        client.remaining_credits(Bucket::Tracks),
                    )?;
                }
                None => writeln!(out, "No live track for {icao24}.")?,
            },
        }
        Ok(())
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
