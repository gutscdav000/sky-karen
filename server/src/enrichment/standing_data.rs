//! vradarserver standing-data: routes and airports.
//!
//! Both are CSV with a header row (sometimes behind a UTF-8 byte order mark)
//! and standard double-quote quoting, spread over many small files:
//! - `routes/schema-01/<letter>/<airline>-all.csv`:
//!   `Callsign,Code,Number,AirlineCode,AirportCodes`, where `AirportCodes` is
//!   a `-`-separated list such as `KJFK-KORD-KLAX`. The other files in those
//!   folders (`AFR-1.csv` and so on) are subsets of `-all.csv` and are ignored.
//! - `airports/schema-01/<char>/<prefix>.csv`:
//!   `Code,Name,ICAO,IATA,Location,CountryISO2,Latitude,Longitude,AltitudeFeet`.

use std::collections::HashMap;
use std::io::Read;
use std::path::{Path, PathBuf};

use super::types::{Airport, AirportCode, Route, text};

use super::{LoadError, open};
use crate::domain::{Latitude, Longitude, Position};

/// Callsign to [`Route`], parsed from standing-data `*-all.csv` files.
///
/// About 485,000 routes, so the index is built for size: callsigns are stored
/// inline in a sorted `Vec`, and all routes share one array of airport codes.
#[derive(Debug, Default)]
pub struct RouteDb {
    /// Sorted by callsign, one entry per callsign.
    entries: Vec<RouteEntry>,
    /// Every route's airports, back to back.
    airports: Vec<AirportCode>,
    skipped_rows: usize,
}

/// One callsign's route: a slice of [`RouteDb::airports`]. 16 bytes.
#[derive(Debug, Clone, Copy)]
struct RouteEntry {
    callsign: CallsignKey,
    start: u32,
    len: u8,
}

/// A callsign of up to eight ASCII characters, zero-padded, so it compares and
/// sorts without an allocation. Real callsigns have at most eight.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
struct CallsignKey([u8; 8]);

impl CallsignKey {
    fn new(callsign: &str) -> Option<Self> {
        let bytes = callsign.trim().as_bytes();
        if bytes.is_empty() || bytes.len() > 8 || !bytes.iter().all(u8::is_ascii_graphic) {
            return None;
        }
        let mut key = [0u8; 8];
        key[..bytes.len()].copy_from_slice(bytes);
        Some(Self(key))
    }
}

impl RouteDb {
    /// Reads every `*-all.csv` file under `dir`, at any depth, in sorted path
    /// order.
    ///
    /// # Errors
    /// [`LoadError::Io`] if a folder or file cannot be read, and
    /// [`LoadError::Format`] if a file lacks a required column. Malformed rows
    /// are skipped and counted.
    pub fn load_dir(dir: &Path) -> Result<Self, LoadError> {
        let mut builder = RouteDbBuilder::default();
        for path in csv_files(dir, |name| name.ends_with("-all.csv"))? {
            builder.add(open(&path)?, &path)?;
        }
        Ok(builder.build())
    }

    /// The route a callsign flies, such as `AAL1`. Surrounding blanks are ignored.
    #[must_use]
    pub fn get(&self, callsign: &str) -> Option<Route<'_>> {
        let key = CallsignKey::new(callsign)?;
        let index = self
            .entries
            .binary_search_by_key(&key, |entry| entry.callsign)
            .ok()?;
        let entry = self.entries[index];
        let start = entry.start as usize;
        Some(Route {
            airports: &self.airports[start..start + usize::from(entry.len)],
        })
    }

    /// How many callsigns have a route.
    #[must_use]
    pub fn len(&self) -> usize {
        self.entries.len()
    }

    /// Whether no routes were loaded.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    /// How many rows were malformed and left out.
    #[must_use]
    pub fn skipped_rows(&self) -> usize {
        self.skipped_rows
    }

    /// The heap memory the index holds, in bytes, not counting allocator
    /// overhead.
    #[must_use]
    pub fn heap_bytes(&self) -> usize {
        self.entries.capacity() * size_of::<RouteEntry>()
            + self.airports.capacity() * size_of::<AirportCode>()
    }
}

/// Collects routes from any number of CSV readers, then sorts them once in
/// [`build`](Self::build).
#[derive(Debug, Default)]
pub struct RouteDbBuilder {
    db: RouteDb,
}

impl RouteDbBuilder {
    /// Adds the rows of one routes CSV file. `path` only labels errors.
    ///
    /// # Errors
    /// As for [`RouteDb::load_dir`].
    pub fn add(&mut self, reader: impl Read, path: &Path) -> Result<(), LoadError> {
        let mut csv = csv_reader(reader);
        let columns = Columns::find(&mut csv, path, &["Callsign", "AirportCodes"])?;
        for row in csv.records() {
            let row = match row {
                Ok(row) => row,
                Err(err) => {
                    skip_or_fail(&err, path)?;
                    self.db.skipped_rows += 1;
                    continue;
                }
            };
            if !self.push(columns.get(&row, 0), columns.get(&row, 1)) {
                self.db.skipped_rows += 1;
            }
        }
        Ok(())
    }

    /// Adds one route such as `KJFK-KLAX`; `false` unless the callsign is
    /// valid and the route has at least two valid codes.
    fn push(&mut self, callsign: &str, codes: &str) -> bool {
        let Some(callsign) = CallsignKey::new(callsign) else {
            return false;
        };
        let Ok(start) = u32::try_from(self.db.airports.len()) else {
            return false;
        };
        let before = self.db.airports.len();
        for code in codes.split('-') {
            if let Some(code) = AirportCode::new(code.trim()) {
                self.db.airports.push(code);
            } else {
                self.db.airports.truncate(before);
                return false;
            }
        }
        let len = self.db.airports.len() - before;
        match u8::try_from(len) {
            Ok(len) if len >= 2 => {
                self.db.entries.push(RouteEntry {
                    callsign,
                    start,
                    len,
                });
                true
            }
            _ => {
                self.db.airports.truncate(before);
                false
            }
        }
    }

    /// Sorts the routes for lookup. If a callsign appears more than once,
    /// the first route added wins.
    #[must_use]
    pub fn build(mut self) -> RouteDb {
        // Stable sort, so the first route for a callsign stays first.
        self.db.entries.sort_by_key(|entry| entry.callsign);
        self.db.entries.dedup_by_key(|entry| entry.callsign);
        self.db.entries.shrink_to_fit();
        self.db.airports.shrink_to_fit();
        self.db
    }
}

/// Airport code to [`Airport`], parsed from standing-data airport files.
#[derive(Debug, Default)]
pub struct AirportDb {
    airports: HashMap<AirportCode, Airport>,
    skipped_rows: usize,
}

impl AirportDb {
    /// Reads every `*.csv` file under `dir`, at any depth.
    ///
    /// # Errors
    /// As for [`RouteDb::load_dir`].
    pub fn load_dir(dir: &Path) -> Result<Self, LoadError> {
        let mut db = Self::default();
        for path in csv_files(dir, |_| true)? {
            db.add(open(&path)?, &path)?;
        }
        db.airports.shrink_to_fit();
        Ok(db)
    }

    /// Adds the rows of one airports CSV file. `path` only labels errors.
    ///
    /// # Errors
    /// As for [`RouteDb::load_dir`].
    pub fn add(&mut self, reader: impl Read, path: &Path) -> Result<(), LoadError> {
        let mut csv = csv_reader(reader);
        let columns = Columns::find(
            &mut csv,
            path,
            &["Code", "Name", "IATA", "Latitude", "Longitude"],
        )?;
        for row in csv.records() {
            let row = match row {
                Ok(row) => row,
                Err(err) => {
                    skip_or_fail(&err, path)?;
                    self.skipped_rows += 1;
                    continue;
                }
            };
            let code = AirportCode::new(columns.get(&row, 0).trim());
            let position = parse_position(columns.get(&row, 3), columns.get(&row, 4));
            match (code, position) {
                (Some(code), Some(position)) => {
                    let airport = Airport {
                        iata: text(columns.get(&row, 2)),
                        name: text(columns.get(&row, 1)).unwrap_or_else(|| code.as_str().into()),
                        position,
                    };
                    self.airports.insert(code, airport);
                }
                _ => self.skipped_rows += 1,
            }
        }
        Ok(())
    }

    /// The airport with this code, such as `KJFK`.
    #[must_use]
    pub fn get(&self, code: &str) -> Option<&Airport> {
        self.get_code(AirportCode::new(code.trim())?)
    }

    /// The airport with this parsed code.
    #[must_use]
    pub fn get_code(&self, code: AirportCode) -> Option<&Airport> {
        self.airports.get(&code)
    }

    /// The positions of a route's airports in order, or `None` if any airport
    /// is unknown.
    #[must_use]
    pub fn resolve(&self, route: Route<'_>) -> Option<Vec<Position>> {
        route
            .airports()
            .iter()
            .map(|&code| self.get_code(code).map(Airport::position))
            .collect()
    }

    /// How many airports were loaded.
    #[must_use]
    pub fn len(&self) -> usize {
        self.airports.len()
    }

    /// Whether no airports were loaded.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.airports.is_empty()
    }

    /// How many rows were malformed and left out.
    #[must_use]
    pub fn skipped_rows(&self) -> usize {
        self.skipped_rows
    }

    /// The heap memory the index holds, in bytes, not counting allocator
    /// overhead. The hash table's size is estimated from its capacity.
    #[must_use]
    pub fn heap_bytes(&self) -> usize {
        let text = |s: &str| s.len();
        let slots = self.airports.capacity() * 8 / 7;
        slots * (size_of::<(AirportCode, Airport)>() + 1)
            + self
                .airports
                .values()
                .map(|airport| text(&airport.name) + airport.iata.as_deref().map_or(0, text))
                .sum::<usize>()
    }
}

fn parse_position(latitude: &str, longitude: &str) -> Option<Position> {
    let latitude = latitude.trim().parse::<f64>().ok()?;
    let longitude = longitude.trim().parse::<f64>().ok()?;
    Some(Position {
        latitude: Latitude::from_degrees(latitude).ok()?,
        longitude: Longitude::from_degrees(longitude).ok()?,
    })
}

fn csv_reader(reader: impl Read) -> csv::Reader<impl Read> {
    csv::ReaderBuilder::new()
        .has_headers(true)
        .flexible(true)
        .from_reader(reader)
}

/// The positions of named columns in one file's header row.
struct Columns(Vec<usize>);

impl Columns {
    fn find(
        csv: &mut csv::Reader<impl Read>,
        path: &Path,
        names: &[&str],
    ) -> Result<Self, LoadError> {
        let headers = match csv.headers() {
            Ok(headers) => headers.clone(),
            Err(err) => {
                skip_or_fail(&err, path)?;
                return Err(LoadError::format(path, format!("unreadable header: {err}")));
            }
        };
        let names_in_file: Vec<&str> = headers
            .iter()
            .map(|name| name.trim_start_matches('\u{feff}').trim())
            .collect();
        names
            .iter()
            .map(|wanted| {
                names_in_file
                    .iter()
                    .position(|name| name == wanted)
                    .ok_or_else(|| LoadError::format(path, format!("no {wanted:?} column")))
            })
            .collect::<Result<_, _>>()
            .map(Self)
    }

    /// The field for the `index`-th requested column; empty if the row is short.
    fn get<'r>(&self, row: &'r csv::StringRecord, index: usize) -> &'r str {
        row.get(self.0[index]).unwrap_or_default()
    }
}

/// Read errors stop the load; a bad row (such as invalid UTF-8) does not.
fn skip_or_fail(err: &csv::Error, path: &Path) -> Result<(), LoadError> {
    if let csv::ErrorKind::Io(io) = err.kind() {
        return Err(LoadError::io(
            path,
            std::io::Error::new(io.kind(), io.to_string()),
        ));
    }
    Ok(())
}

/// Every `.csv` file under `dir` whose name passes `keep`, sorted so the load
/// order (and so which duplicate wins) does not depend on the file system.
fn csv_files(dir: &Path, keep: impl Fn(&str) -> bool) -> Result<Vec<PathBuf>, LoadError> {
    let mut found = Vec::new();
    let mut pending = vec![dir.to_path_buf()];
    while let Some(dir) = pending.pop() {
        let entries = std::fs::read_dir(&dir).map_err(|source| LoadError::io(&dir, source))?;
        for entry in entries {
            let entry = entry.map_err(|source| LoadError::io(&dir, source))?;
            let path = entry.path();
            let kind = entry
                .file_type()
                .map_err(|source| LoadError::io(&path, source))?;
            if kind.is_dir() {
                pending.push(path);
            } else if path.extension().is_some_and(|ext| ext == "csv")
                && let Some(name) = path.file_name().and_then(|name| name.to_str())
                && keep(name)
            {
                found.push(path);
            }
        }
    }
    found.sort();
    Ok(found)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn routes(csv: &str) -> RouteDb {
        let mut builder = RouteDbBuilder::default();
        builder.add(csv.as_bytes(), Path::new("test.csv")).unwrap();
        builder.build()
    }

    #[test]
    fn entries_stay_sixteen_bytes() {
        assert_eq!(size_of::<RouteEntry>(), 16);
    }

    #[test]
    fn route_codes_keep_their_order() {
        let db = routes(
            "Callsign,Code,Number,AirlineCode,AirportCodes\nAAL7,AAL,7,AAL,KJFK-KORD-KLAX\n",
        );
        let codes: Vec<_> = db
            .get("AAL7")
            .unwrap()
            .airports()
            .iter()
            .map(AirportCode::as_str)
            .collect();
        assert_eq!(codes, ["KJFK", "KORD", "KLAX"]);
        assert!(db.get(" AAL7 ").is_some());
    }

    #[test]
    fn the_first_route_for_a_callsign_wins_and_lookup_finds_every_route() {
        let db = routes(
            "Callsign,AirportCodes\nC3,EGLL-EDDF\nA1,KJFK-KLAX\nB2,KORD-KDEN\nA1,EGLL-KJFK\n",
        );
        assert_eq!(db.len(), 3);
        assert_eq!(db.get("A1").unwrap().origin().as_str(), "KJFK");
        assert_eq!(db.get("B2").unwrap().destination().as_str(), "KDEN");
        assert_eq!(db.get("C3").unwrap().origin().as_str(), "EGLL");
        assert!(db.get("D4").is_none());
        assert!(db.get("").is_none());
    }

    #[test]
    fn columns_are_found_by_name_not_position() {
        let db = routes("AirportCodes,Callsign\nEGLL-KJFK,BAW1\n");
        assert_eq!(db.get("BAW1").unwrap().origin().as_str(), "EGLL");
    }

    #[test]
    fn one_airport_or_an_empty_code_is_not_a_route() {
        let db = routes(
            "Callsign,AirportCodes\nA1,KJFK\nA2,KJFK--KLAX\nA3,\nA4\n,KJFK-KLAX\nTOOLONG12,KJFK-KLAX\nA5,KJFK-KLAX\n",
        );
        assert_eq!(db.len(), 1);
        assert_eq!(db.skipped_rows(), 6);
        // A rejected row leaves no codes behind: A5 still reads correctly.
        let codes: Vec<_> = db
            .get("A5")
            .unwrap()
            .airports()
            .iter()
            .map(AirportCode::as_str)
            .collect();
        assert_eq!(codes, ["KJFK", "KLAX"]);
    }

    #[test]
    fn a_missing_column_is_a_format_error() {
        let mut builder = RouteDbBuilder::default();
        let err = builder
            .add("Callsign,Code\nAAL1,AAL\n".as_bytes(), Path::new("bad.csv"))
            .unwrap_err();
        assert!(matches!(err, LoadError::Format { .. }), "{err:?}");
        assert!(err.to_string().contains("bad.csv"));
    }

    #[test]
    fn airports_reject_out_of_range_or_missing_coordinates() {
        let mut db = AirportDb::default();
        db.add(
            "Code,Name,IATA,Latitude,Longitude\nAAAA,A,,91,0\nBBBB,B,,0,181\nCCCC,C,,x,0\nDDDD,,,1.5,-2.5\n"
                .as_bytes(),
            Path::new("a.csv"),
        )
        .unwrap();
        assert_eq!(db.len(), 1);
        assert_eq!(db.skipped_rows(), 3);
        let airport = db.get("dddd").unwrap();
        // A missing name falls back to the code.
        assert_eq!(airport.name(), "DDDD");
        assert_eq!(airport.iata(), None);
    }
}
