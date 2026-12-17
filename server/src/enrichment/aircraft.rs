//! The tar1090-db aircraft file: `icao24` to registration, type and operator.
//!
//! Each line is `icao;reg;type;flags;description;year;owner;` with no header
//! and no quoting: a `"` in the description is literal text. The file ships
//! gzip-compressed as `aircraft.csv.gz`.
//!
//! About 650,000 rows, so the index is built for size: rows are a sorted
//! `Vec` searched by address, and all text lives in one [`TextPool`] that
//! stores each distinct type, description and operator once.

use std::collections::HashMap;
use std::io::{BufRead, BufReader};
use std::num::{NonZeroU16, NonZeroU32};
use std::path::Path;

use flate2::read::GzDecoder;

use super::types::AircraftRecord;
use super::{LoadError, open};
use crate::domain::Icao24;

/// `icao24` to [`AircraftRecord`], parsed from tar1090-db.
#[derive(Debug, Default)]
pub struct AircraftDb {
    /// Sorted by address, one row per address.
    rows: Vec<(Icao24, Row)>,
    text: TextPool,
    skipped_rows: usize,
}

/// One airframe; text fields point into the pool. 20 bytes.
#[derive(Debug, Clone, Copy)]
struct Row {
    registration: Option<TextId>,
    type_code: Option<TextId>,
    type_name: Option<TextId>,
    operator: Option<TextId>,
    year: Option<NonZeroU16>,
}

impl AircraftDb {
    /// Reads a tar1090-db file; a path ending in `.gz` is decompressed.
    ///
    /// # Errors
    /// [`LoadError::Io`] if the file cannot be opened or read. Malformed rows
    /// are skipped and counted in [`skipped_rows`](Self::skipped_rows).
    pub fn load(path: &Path) -> Result<Self, LoadError> {
        let file = open(path)?;
        let gzipped = path.extension().is_some_and(|ext| ext == "gz");
        let reader: Box<dyn BufRead> = if gzipped {
            Box::new(BufReader::new(GzDecoder::new(file)))
        } else {
            Box::new(BufReader::new(file))
        };
        Self::parse(reader).map_err(|source| LoadError::io(path, source))
    }

    /// Parses tar1090-db lines from any reader. If an address appears twice,
    /// the first row wins.
    ///
    /// # Errors
    /// Only when reading fails; malformed rows are skipped and counted.
    pub fn parse(mut reader: impl BufRead) -> std::io::Result<Self> {
        let mut db = Self::default();
        let mut builder = PoolBuilder::default();
        let mut line = Vec::new();
        loop {
            line.clear();
            if reader.read_until(b'\n', &mut line)? == 0 {
                break;
            }
            let line = String::from_utf8_lossy(&line);
            let line = line.trim_end_matches(['\r', '\n']);
            if line.is_empty() {
                continue;
            }
            match parse_line(line, &mut db.text, &mut builder) {
                Some(row) => db.rows.push(row),
                None => db.skipped_rows += 1,
            }
        }
        // Stable sort, so the first row for an address stays first.
        db.rows.sort_by_key(|(icao, _)| *icao);
        db.rows.dedup_by_key(|(icao, _)| *icao);
        db.rows.shrink_to_fit();
        db.text.shrink_to_fit();
        Ok(db)
    }

    /// The record for one airframe.
    #[must_use]
    pub fn get(&self, icao24: Icao24) -> Option<AircraftRecord<'_>> {
        let index = self
            .rows
            .binary_search_by_key(&icao24, |(icao, _)| *icao)
            .ok()?;
        let row = self.rows[index].1;
        let text = |id: Option<TextId>| id.map(|id| self.text.get(id));
        Some(AircraftRecord {
            registration: text(row.registration),
            type_code: text(row.type_code),
            type_name: text(row.type_name),
            year: row.year.map(NonZeroU16::get),
            operator: text(row.operator),
        })
    }

    /// How many airframes the database holds.
    #[must_use]
    pub fn len(&self) -> usize {
        self.rows.len()
    }

    /// Whether the database is empty.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.rows.is_empty()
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
        self.rows.capacity() * size_of::<(Icao24, Row)>()
            + self.text.text.capacity()
            + self.text.ends.capacity() * size_of::<u32>()
    }
}

/// One line, or `None` if the address is not six hexadecimal digits.
fn parse_line(line: &str, pool: &mut TextPool, builder: &mut PoolBuilder) -> Option<(Icao24, Row)> {
    let mut fields = line.split(';');
    let icao: Icao24 = fields.next()?.trim().parse().ok()?;
    let mut next = || fields.next().unwrap_or_default().trim();
    // Registrations are nearly all distinct: store them without a lookup.
    let registration = pool.push(next());
    let type_code = builder.intern(pool, next());
    let _flags = next();
    let type_name = builder.intern(pool, next());
    let year = next().parse().ok().and_then(NonZeroU16::new);
    let operator = builder.intern(pool, next());
    Some((
        icao,
        Row {
            registration,
            type_code,
            type_name,
            operator,
            year,
        },
    ))
}

/// A string in a [`TextPool`]: its index plus one, so `Option<TextId>` is
/// four bytes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct TextId(NonZeroU32);

/// Many short strings in one buffer, with no allocation per string.
#[derive(Debug, Default)]
struct TextPool {
    text: String,
    /// End offset of each string in `text`; string `i` starts where `i - 1` ends.
    ends: Vec<u32>,
}

impl TextPool {
    /// Appends `s`; `None` for an empty string or a full pool (4 GiB).
    fn push(&mut self, s: &str) -> Option<TextId> {
        if s.is_empty() {
            return None;
        }
        let end = u32::try_from(self.text.len() + s.len()).ok()?;
        let id = NonZeroU32::new(u32::try_from(self.ends.len() + 1).ok()?)?;
        self.text.push_str(s);
        self.ends.push(end);
        Some(TextId(id))
    }

    fn get(&self, id: TextId) -> &str {
        let index = id.0.get() as usize - 1;
        let start = if index == 0 {
            0
        } else {
            self.ends[index - 1] as usize
        };
        &self.text[start..self.ends[index] as usize]
    }

    fn shrink_to_fit(&mut self) {
        self.text.shrink_to_fit();
        self.ends.shrink_to_fit();
    }
}

/// Load-time index that stores each repeated string once. Dropped after the
/// load.
#[derive(Default)]
struct PoolBuilder {
    seen: HashMap<Box<str>, TextId>,
}

impl PoolBuilder {
    fn intern(&mut self, pool: &mut TextPool, s: &str) -> Option<TextId> {
        if let Some(&id) = self.seen.get(s) {
            return Some(id);
        }
        let id = pool.push(s)?;
        self.seen.insert(s.into(), id);
        Some(id)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn icao(hex: &str) -> Icao24 {
        hex.parse().unwrap()
    }

    #[test]
    fn parses_all_fields() {
        let db = AircraftDb::parse(
            "A4D849;N401AN;B738;00;BOEING 737-800;2013;American Airlines;\n".as_bytes(),
        )
        .unwrap();
        let record = db.get(icao("a4d849")).unwrap();
        assert_eq!(record.registration(), Some("N401AN"));
        assert_eq!(record.type_code(), Some("B738"));
        assert_eq!(record.type_name(), Some("BOEING 737-800"));
        assert_eq!(record.year(), Some(2013));
        assert_eq!(record.operator(), Some("American Airlines"));
    }

    #[test]
    fn short_lines_crlf_and_blank_lines_are_tolerated() {
        let db = AircraftDb::parse("3C6444;D-AIBD;A319\r\n\n".as_bytes()).unwrap();
        let record = db.get(icao("3c6444")).unwrap();
        assert_eq!(record.registration(), Some("D-AIBD"));
        assert_eq!(record.type_code(), Some("A319"));
        assert_eq!(record.type_name(), None);
        assert_eq!(record.year(), None);
        assert_eq!(record.operator(), None);
        assert_eq!(db.skipped_rows(), 0);
    }

    #[test]
    fn bad_addresses_are_skipped_and_counted() {
        let db = AircraftDb::parse("XYZ;a;b\n1234567;a;b\n;;\n".as_bytes()).unwrap();
        assert!(db.is_empty());
        assert_eq!(db.skipped_rows(), 3);
    }

    #[test]
    fn invalid_utf8_does_not_abort_the_load() {
        let db = AircraftDb::parse(&b"A4D849;N401AN;B738;00;BOEING \xff;;;\n"[..]).unwrap();
        assert_eq!(db.len(), 1);
    }

    #[test]
    fn the_first_row_for_an_address_wins_and_lookup_finds_every_row() {
        let db = AircraftDb::parse(
            "000003;C;;\n000001;FIRST;;\n000002;B;;\n000001;SECOND;;\n".as_bytes(),
        )
        .unwrap();
        assert_eq!(db.len(), 3);
        assert_eq!(
            db.get(icao("000001")).unwrap().registration(),
            Some("FIRST")
        );
        assert_eq!(db.get(icao("000002")).unwrap().registration(), Some("B"));
        assert_eq!(db.get(icao("000003")).unwrap().registration(), Some("C"));
        assert!(db.get(icao("000004")).is_none());
    }

    #[test]
    fn repeated_text_is_stored_once() {
        let db = AircraftDb::parse(
            "000001;R1;B738;00;BOEING 737-800;;AAL;\n000002;R2;B738;00;BOEING 737-800;;AAL;\n"
                .as_bytes(),
        )
        .unwrap();
        // Two registrations plus one each of type, description and operator.
        assert_eq!(db.text.ends.len(), 5);
        assert_eq!(
            db.get(icao("000002")).unwrap().type_name(),
            Some("BOEING 737-800")
        );
    }

    #[test]
    fn rows_stay_twenty_bytes() {
        assert_eq!(size_of::<Row>(), 20);
    }

    #[test]
    fn pool_strings_come_back_intact() {
        let mut pool = TextPool::default();
        let a = pool.push("alpha").unwrap();
        assert!(pool.push("").is_none());
        let b = pool.push("β").unwrap();
        assert_eq!(pool.get(a), "alpha");
        assert_eq!(pool.get(b), "β");
    }
}
