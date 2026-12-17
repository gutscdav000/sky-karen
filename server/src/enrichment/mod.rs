//! Static enrichment: aircraft types and flight routes from local files.
//!
//! Live positions carry only an `icao24` address and a callsign. These
//! indexes add the airframe's registration, type and operator, and the
//! callsign's usual origin, stops and destination, with no API call:
//! - [`AircraftDb`]: `icao24` to [`AircraftRecord`], from tar1090-db
//!   `aircraft.csv.gz`.
//! - [`RouteDb`]: callsign to [`Route`] (ordered [`AirportCode`]s), from
//!   vradarserver standing-data `routes/`.
//! - [`AirportDb`]: airport code to [`Airport`] (IATA code, name, position),
//!   from standing-data `airports/`.
//! - [`RoutePlausibility`]: hides a route when the aircraft is too far from
//!   it to be flying it.
//!
//! `just enrichment-data` (in `server/`) downloads the files into the
//! git-ignored `server/data/`; [`StaticData::load`] reads that folder. Loading
//! is a plain function over paths or readers: there is no global state, and
//! the caller decides when to load and where to keep the result.
//!
//! # Sources and licenses
//! - vradarserver standing-data (<https://github.com/vradarserver/standing-data>)
//!   is CC0 (public domain).
//! - tar1090-db (<https://github.com/wiedehopf/tar1090-db>, branch `csv`) does
//!   not state a license. If that becomes a problem, the OpenSky aircraft
//!   database (2025-08 snapshot) is an alternative source for the same fields.
//!
//! The file formats stay private to this module: `aircraft.rs` parses
//! tar1090-db and `standing_data.rs` parses routes and airports. Callers see
//! only the provider-neutral types re-exported here.

mod aircraft;
mod plausibility;
mod standing_data;
mod types;

use std::fs::File;
use std::path::{Path, PathBuf};

pub use aircraft::AircraftDb;
pub use plausibility::{RoutePlausibility, distance_to_route};
pub use standing_data::{AirportDb, RouteDb, RouteDbBuilder};
pub use types::{AircraftRecord, Airport, AirportCode, Route};

use crate::domain::Position;

/// Where each source lives inside a data folder, as `just enrichment-data`
/// lays it out.
pub mod layout {
    /// The tar1090-db aircraft file.
    pub const AIRCRAFT: &str = "aircraft.csv.gz";
    /// The standing-data routes folder.
    pub const ROUTES: &str = "standing-data/routes";
    /// The standing-data airports folder.
    pub const AIRPORTS: &str = "standing-data/airports";
}

/// All three indexes, loaded together.
#[derive(Debug, Default)]
pub struct StaticData {
    /// Airframes by `icao24`.
    pub aircraft: AircraftDb,
    /// Routes by callsign.
    pub routes: RouteDb,
    /// Airports by code.
    pub airports: AirportDb,
}

impl StaticData {
    /// Loads every source from a data folder laid out as in [`layout`].
    ///
    /// # Errors
    /// The first [`LoadError`] from any source.
    pub fn load(dir: &Path) -> Result<Self, LoadError> {
        Ok(Self {
            aircraft: AircraftDb::load(&dir.join(layout::AIRCRAFT))?,
            routes: RouteDb::load_dir(&dir.join(layout::ROUTES))?,
            airports: AirportDb::load_dir(&dir.join(layout::AIRPORTS))?,
        })
    }

    /// The route for `callsign`, if it is known, all its airports are known,
    /// and `aircraft` is close enough to it by `check`. Otherwise `None`: the
    /// route should not be shown.
    #[must_use]
    pub fn plausible_route(
        &self,
        callsign: &str,
        aircraft: Position,
        check: &RoutePlausibility,
    ) -> Option<Route<'_>> {
        let route = self.routes.get(callsign)?;
        let airports = self.airports.resolve(route)?;
        check.accepts(aircraft, &airports).then_some(route)
    }

    /// The route to show for `callsign` now. With a current `position`, the
    /// route must pass [`plausible_route`](Self::plausible_route); without
    /// one, the route database's entry is returned unchecked.
    #[must_use]
    pub fn current_route(
        &self,
        callsign: &str,
        position: Option<Position>,
        check: &RoutePlausibility,
    ) -> Option<Route<'_>> {
        match position {
            Some(position) => self.plausible_route(callsign, position, check),
            None => self.routes.get(callsign),
        }
    }
}

/// Why a source could not be loaded.
#[derive(Debug, thiserror::Error)]
pub enum LoadError {
    /// A file or folder could not be opened or read.
    #[error("cannot read {}: {source}", path.display())]
    Io {
        /// The file or folder.
        path: PathBuf,
        /// The underlying error.
        source: std::io::Error,
    },
    /// A file is not in the expected format, such as a missing column.
    #[error("unexpected format in {}: {message}", path.display())]
    Format {
        /// The file.
        path: PathBuf,
        /// What is wrong.
        message: String,
    },
}

impl LoadError {
    fn io(path: &Path, source: std::io::Error) -> Self {
        Self::Io {
            path: path.to_path_buf(),
            source,
        }
    }

    fn format(path: &Path, message: String) -> Self {
        Self::Format {
            path: path.to_path_buf(),
            message,
        }
    }
}

fn open(path: &Path) -> Result<File, LoadError> {
    File::open(path).map_err(|source| LoadError::io(path, source))
}
