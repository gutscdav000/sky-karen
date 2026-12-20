//! The live data: the aircraft store and the trails, each behind its own lock.
//!
//! [`LiveData`] is the port the [`LiveService`](super::LiveService) writes
//! each poll's snapshot through and the HTTP layer reads through.
//! [`LockedData`] is the real adapter. Others wrap it, for example to trace
//! each ingest.

use std::sync::{PoisonError, RwLock};

use jiff::Timestamp;

use super::governor::Poll;
use super::store::{AircraftStore, IngestReport, Sample, StoreConfig};
use super::trail::{TrailConfig, TrailPoint, Trails};
use crate::domain::{Icao24, Snapshot};

/// Where the live service keeps what it polled.
pub trait LiveData: Send + Sync + 'static {
    /// Ingests `snapshot`, which `poll` fetched, at `now`, and records the
    /// accepted samples in the trails.
    fn ingest(&self, poll: &Poll, snapshot: &Snapshot, now: Timestamp) -> IngestReport;

    /// Runs `read` with shared access to the store, exactly once.
    fn read(&self, read: &mut dyn FnMut(&AircraftStore));

    /// The live trail of `icao24` strictly after `after`, oldest first.
    fn trail(&self, icao24: Icao24, after: Timestamp) -> Vec<TrailPoint>;
}

impl<D: LiveData + ?Sized> LiveData for Box<D> {
    fn ingest(&self, poll: &Poll, snapshot: &Snapshot, now: Timestamp) -> IngestReport {
        (**self).ingest(poll, snapshot, now)
    }

    fn read(&self, read: &mut dyn FnMut(&AircraftStore)) {
        (**self).read(read);
    }

    fn trail(&self, icao24: Icao24, after: Timestamp) -> Vec<TrailPoint> {
        (**self).trail(icao24, after)
    }
}

/// The store and the trails, each behind a [`RwLock`].
///
/// Many readers can build responses from the store at the same time; only an
/// ingest takes it for writing. The trails have their own lock, so a trace
/// request never waits for the store. An ingest releases the store lock
/// before it takes the trails' lock: the two are never held together.
#[derive(Debug)]
pub struct LockedData {
    store: RwLock<AircraftStore>,
    trails: RwLock<Trails>,
}

impl LockedData {
    /// An empty store and empty trails.
    #[must_use]
    pub fn new(store: StoreConfig, trail: TrailConfig) -> Self {
        Self {
            store: RwLock::new(AircraftStore::new(store)),
            trails: RwLock::new(Trails::new(trail)),
        }
    }
}

impl LiveData for LockedData {
    fn ingest(&self, _poll: &Poll, snapshot: &Snapshot, now: Timestamp) -> IngestReport {
        let (report, accepted) = {
            let mut store = self.store.write().unwrap_or_else(PoisonError::into_inner);
            let report = store.ingest(snapshot);
            // This ingest's change set: the newest sample of every aircraft
            // it added or changed. The trails skip samples they already have
            // (an aircraft that only turned stale). With
            // `StoreConfig::change_history` 0 there is no change set and the
            // trails stay empty.
            let accepted: Vec<(Icao24, Sample)> = store
                .changes_since(report.epoch - 1)
                .map_or_else(Vec::new, |changes| {
                    changes
                        .upserted
                        .into_iter()
                        .map(|(icao24, update)| (icao24, update.sample))
                        .collect()
                });
            (report, accepted)
        };
        self.trails
            .write()
            .unwrap_or_else(PoisonError::into_inner)
            .record(accepted.iter().map(|(icao24, s)| (*icao24, s)), now);
        report
    }

    fn read(&self, read: &mut dyn FnMut(&AircraftStore)) {
        read(&self.store.read().unwrap_or_else(PoisonError::into_inner));
    }

    fn trail(&self, icao24: Icao24, after: Timestamp) -> Vec<TrailPoint> {
        self.trails
            .read()
            .unwrap_or_else(PoisonError::into_inner)
            .after(icao24, after)
    }
}
