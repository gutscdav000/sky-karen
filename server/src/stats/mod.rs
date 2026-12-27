//! Statistics of the global snapshot (F-24). Not implemented yet.

mod taxonomy;

use std::sync::Arc;

use jiff::Timestamp;

pub use taxonomy::{Category, category_of};

use crate::domain::{Icao24, Position, Snapshot};
use crate::enrichment::StaticData;
use crate::live::governor::Poll;
use crate::live::{AircraftStore, IngestReport, LiveData, TrailPoint};

/// The country at `position`; `None` over sea or outside every outline.
#[must_use]
pub fn country_at(_position: Position) -> Option<&'static str> {
    None
}

/// The statistics of the last global snapshot.
#[derive(Debug, Default)]
pub struct LatestStats(());

/// A [`LiveData`] that computes the statistics after each global snapshot.
#[derive(Debug)]
pub struct StatsData<D> {
    inner: D,
}

impl<D: LiveData> StatsData<D> {
    /// Computes over `inner`, with aircraft types from `data`, into `latest`.
    pub fn new(inner: D, _data: Arc<StaticData>, _latest: Arc<LatestStats>) -> Self {
        Self { inner }
    }
}

impl<D: LiveData> LiveData for StatsData<D> {
    fn ingest(&self, poll: &Poll, snapshot: &Snapshot, now: Timestamp) -> IngestReport {
        self.inner.ingest(poll, snapshot, now)
    }

    fn read(&self, read: &mut dyn FnMut(&AircraftStore)) {
        self.inner.read(read);
    }

    fn trail(&self, icao24: Icao24, after: Timestamp) -> Vec<TrailPoint> {
        self.inner.trail(icao24, after)
    }
}
