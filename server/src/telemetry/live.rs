//! Traced adapters of the live service's ports: one trace per OpenSky poll.
//!
//! A poll is two port calls: [`StatesSource::states`], then, if it
//! succeeded, [`LiveData::ingest`]. [`TracedStatesSource`] opens the poll's
//! root span, `live.poll`, and keeps it open in [`PollSpans`];
//! [`TracedLiveData`] ingests under it and then closes it. The trace is
//!
//! ```text
//! live.poll        lane, kind, cost: the governor's decision
//! ├ opensky.states rows, credits_remaining, error
//! └ store.ingest   epoch, accepted, stale, removed
//! ```
//!
//! [`PollSpans`] also remembers which poll made each recent epoch, so a
//! request that reads an epoch can link to the poll that made it.

use std::collections::VecDeque;
use std::future::Future;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use jiff::Timestamp;
use opentelemetry::trace::{SpanContext, TraceContextExt as _};
use tracing::field::{Empty, display};
use tracing::{Instrument as _, Span};
use tracing_opentelemetry::OpenTelemetrySpanExt as _;

use super::int;
use crate::domain::{Icao24, Snapshot};
use crate::live::governor::{Lane, Poll};
use crate::live::{AircraftStore, IngestReport, LiveData, StatesSource, TrailPoint};
use crate::opensky;

/// How many recent epochs keep a link to the poll that made them.
const REMEMBERED_EPOCHS: usize = 64;

/// The poll spans the traced live adapters share: the open `live.poll` span
/// of each lane, and the span context of the poll behind each recent epoch.
#[derive(Debug, Default)]
pub struct PollSpans {
    /// Index 0 is the overview lane, 1 the focus lane. A lane has at most one
    /// poll in flight, so one slot per lane is enough.
    open: Mutex<[Option<Span>; 2]>,
    epochs: Mutex<VecDeque<(u64, SpanContext)>>,
}

impl PollSpans {
    fn keep_open(&self, lane: Lane, span: Span) {
        lock(&self.open)[slot(lane)] = Some(span);
    }

    fn take_open(&self, lane: Lane) -> Option<Span> {
        lock(&self.open)[slot(lane)].take()
    }

    fn remember(&self, epoch: u64, poll: &Span) {
        let context = poll.context().span().span_context().clone();
        if !context.is_valid() {
            return;
        }
        let mut epochs = lock(&self.epochs);
        if epochs.len() == REMEMBERED_EPOCHS {
            epochs.pop_front();
        }
        epochs.push_back((epoch, context));
    }

    /// The span context of the poll that made `epoch`, if it is recent.
    pub(super) fn poll_of(&self, epoch: u64) -> Option<SpanContext> {
        lock(&self.epochs)
            .iter()
            .rev()
            .find(|(e, _)| *e == epoch)
            .map(|(_, context)| context.clone())
    }
}

const fn slot(lane: Lane) -> usize {
    match lane {
        Lane::Overview => 0,
        Lane::Focus => 1,
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// A [`StatesSource`] that opens a `live.poll` root span per poll, with the
/// OpenSky request as its child.
#[derive(Debug)]
pub struct TracedStatesSource<S> {
    inner: S,
    spans: Arc<PollSpans>,
}

impl<S: StatesSource> TracedStatesSource<S> {
    /// Traces `inner`, sharing `spans` with the [`TracedLiveData`] that
    /// ingests its snapshots.
    pub fn new(inner: S, spans: Arc<PollSpans>) -> Self {
        Self { inner, spans }
    }
}

impl<S: StatesSource> StatesSource for TracedStatesSource<S> {
    fn states(&self, poll: &Poll) -> impl Future<Output = Result<Snapshot, opensky::Error>> + Send {
        let poll_span = tracing::info_span!(
            parent: None,
            "live.poll",
            lane = poll.lane.as_str(),
            kind = poll.kind.as_str(),
            cost = i64::from(poll.cost()),
            otel.status_code = Empty,
        );
        let request = tracing::info_span!(
            parent: &poll_span,
            "opensky.states",
            otel.kind = "client",
            otel.status_code = Empty,
            rows = Empty,
            credits_remaining = Empty,
            error = Empty,
        );
        let lane = poll.lane;
        let sent = self.inner.states(poll).instrument(request.clone());
        async move {
            let result = sent.await;
            match &result {
                Ok(snapshot) => {
                    request.record("rows", int(snapshot.states.len()));
                    request.record(
                        "credits_remaining",
                        self.inner.remaining_credits().map(i64::from),
                    );
                    // Closed by the ingest that follows.
                    self.spans.keep_open(lane, poll_span);
                }
                Err(error) => {
                    request.record("error", display(error));
                    request.record("otel.status_code", "ERROR");
                    poll_span.record("otel.status_code", "ERROR");
                }
            }
            result
        }
    }

    fn remaining_credits(&self) -> Option<u32> {
        self.inner.remaining_credits()
    }
}

/// A [`LiveData`] that traces each ingest as a `store.ingest` span under its
/// poll's `live.poll` span. Reads are not traced here; the API's
/// [`TracedLiveFeed`](super::TracedLiveFeed) traces the reads of requests.
#[derive(Debug)]
pub struct TracedLiveData<D> {
    inner: D,
    spans: Arc<PollSpans>,
}

impl<D: LiveData> TracedLiveData<D> {
    /// Traces `inner`, sharing `spans` with the [`TracedStatesSource`] that
    /// fetches the snapshots.
    pub fn new(inner: D, spans: Arc<PollSpans>) -> Self {
        Self { inner, spans }
    }
}

impl<D: LiveData> LiveData for TracedLiveData<D> {
    fn ingest(&self, poll: &Poll, snapshot: &Snapshot, now: Timestamp) -> IngestReport {
        let poll_span = self.spans.take_open(poll.lane).unwrap_or_else(Span::none);
        let span = tracing::info_span!(
            parent: &poll_span,
            "store.ingest",
            rows = int(snapshot.states.len()),
            epoch = Empty,
            accepted = Empty,
            stale = Empty,
            removed = Empty,
        );
        let report = span.in_scope(|| self.inner.ingest(poll, snapshot, now));
        span.record("epoch", int(report.epoch));
        span.record("accepted", int(report.counts.accepted));
        span.record("stale", int(report.counts.stale));
        span.record("removed", int(report.counts.removed));
        self.spans.remember(report.epoch, &poll_span);
        report
    }

    fn read(&self, read: &mut dyn FnMut(&AircraftStore)) {
        self.inner.read(read);
    }

    fn trail(&self, icao24: Icao24, after: Timestamp) -> Vec<TrailPoint> {
        self.inner.trail(icao24, after)
    }
}
