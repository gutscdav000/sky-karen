//! Plain-text rendering of OpenSky results.

use std::fmt::Display;
use std::io::{self, Write};

use sky_karen::opensky::{Snapshot, StateVector, Track};

pub(super) fn print_snapshot(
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

pub(super) fn print_track(
    out: &mut impl Write,
    track: &Track,
    credits: Option<u32>,
) -> io::Result<()> {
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
