//! Loads the static enrichment files and reports load time and memory.
//!
//! Run `just enrichment-data` first, then `just enrichment-measure`.
//! Memory is the process's resident set size from `ps`, before and after the
//! load, so it also counts parse buffers the allocator has not returned to
//! the system. "Heap held" is what the indexes keep, from `heap_bytes()`.

use std::path::PathBuf;
use std::process::{Command, ExitCode};
use std::time::Instant;

use sky_karen::enrichment::{AircraftDb, AirportDb, RouteDb, layout};

fn main() -> ExitCode {
    let dir = PathBuf::from(std::env::args().nth(1).unwrap_or_else(|| "data".into()));
    let before = rss_kib();

    let start = Instant::now();
    let aircraft = match AircraftDb::load(&dir.join(layout::AIRCRAFT)) {
        Ok(db) => db,
        Err(err) => return fail(&err),
    };
    let aircraft_time = start.elapsed();
    let after_aircraft = rss_kib();

    let start = Instant::now();
    let routes = match RouteDb::load_dir(&dir.join(layout::ROUTES)) {
        Ok(db) => db,
        Err(err) => return fail(&err),
    };
    let routes_time = start.elapsed();
    let after_routes = rss_kib();

    let start = Instant::now();
    let airports = match AirportDb::load_dir(&dir.join(layout::AIRPORTS)) {
        Ok(db) => db,
        Err(err) => return fail(&err),
    };
    let airports_time = start.elapsed();
    let after_airports = rss_kib();

    println!("source    rows      skipped  time      RSS added  heap held");
    let line = |name: &str,
                len: usize,
                skipped: usize,
                time: std::time::Duration,
                from,
                to,
                heap: usize| {
        println!(
            "{name:<9} {len:<9} {skipped:<8} {:>6} ms {:<10} {}",
            time.as_millis(),
            mib(from, to),
            mib(Some(0), Some(heap as u64 / 1024))
        );
    };
    line(
        "aircraft",
        aircraft.len(),
        aircraft.skipped_rows(),
        aircraft_time,
        before,
        after_aircraft,
        aircraft.heap_bytes(),
    );
    line(
        "routes",
        routes.len(),
        routes.skipped_rows(),
        routes_time,
        after_aircraft,
        after_routes,
        routes.heap_bytes(),
    );
    line(
        "airports",
        airports.len(),
        airports.skipped_rows(),
        airports_time,
        after_routes,
        after_airports,
        airports.heap_bytes(),
    );
    let heap = aircraft.heap_bytes() + routes.heap_bytes() + airports.heap_bytes();
    println!(
        "total     {:>27} ms {:<10} {}",
        (aircraft_time + routes_time + airports_time).as_millis(),
        mib(before, after_airports),
        mib(Some(0), Some(heap as u64 / 1024))
    );
    ExitCode::SUCCESS
}

fn fail(err: &dyn std::error::Error) -> ExitCode {
    eprintln!("{err}");
    ExitCode::FAILURE
}

/// Resident set size in KiB, or `None` where `ps` is missing.
fn rss_kib() -> Option<u64> {
    let output = Command::new("ps")
        .args(["-o", "rss=", "-p", &std::process::id().to_string()])
        .output()
        .ok()?;
    String::from_utf8_lossy(&output.stdout).trim().parse().ok()
}

fn mib(from: Option<u64>, to: Option<u64>) -> String {
    match (from, to) {
        #[allow(clippy::cast_precision_loss)]
        (Some(from), Some(to)) => format!("{:.1} MiB", to.saturating_sub(from) as f64 / 1024.0),
        _ => "unknown".into(),
    }
}
