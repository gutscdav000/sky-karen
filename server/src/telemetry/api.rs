//! Traced adapters of the HTTP API's ports: the child spans of a request.
//!
//! A cache hit in front of ADSB.lol shows as a request with no
//! `adsblol.*` child span.

use std::collections::BTreeSet;
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use jiff::{SignedDuration, Timestamp};
use tracing::Instrument as _;
use tracing::field::{Empty, display};
use tracing_opentelemetry::OpenTelemetrySpanExt as _;

use super::{PollSpans, int};
use crate::adsblol::{self, FlightRoute, RouteQuery, Trace, TraceSpan};
use crate::api::{LiveFeed, LiveFlight, LiveLookup, LiveTrail, RouteSource, TraceSource};
use crate::domain::{BoundingBox, Icao24, Position};
use crate::live::{AircraftStore, LiveStatus, TrailPoint};

/// A [`LiveFeed`] that traces the store reads and the wait for current data
/// of each `/live` request. A store read links to the poll that made the
/// epoch it read.
pub struct TracedLiveFeed {
    inner: Arc<dyn LiveFeed>,
    spans: Arc<PollSpans>,
}

impl TracedLiveFeed {
    /// Traces `inner`. `spans` is shared with the traced poll adapters, for
    /// the links to polls.
    pub fn new(inner: Arc<dyn LiveFeed>, spans: Arc<PollSpans>) -> Self {
        Self { inner, spans }
    }
}

impl LiveFeed for TracedLiveFeed {
    fn register(&self, id: String, view: BoundingBox, selected: Option<Position>) {
        self.inner.register(id, view, selected);
    }

    fn live_status(&self) -> LiveStatus {
        self.inner.live_status()
    }

    fn with_store(&self, read: &mut dyn FnMut(&AircraftStore)) {
        let span = tracing::info_span!("store.read", epoch = Empty);
        let _entered = span.enter();
        self.inner.with_store(&mut |store| {
            let epoch = store.epoch();
            span.record("epoch", int(epoch));
            if let Some(poll) = self.spans.poll_of(epoch) {
                span.add_link(poll);
            }
            read(store);
        });
    }

    fn wait_for_current(&self, limit: Duration) -> Pin<Box<dyn Future<Output = ()> + Send + '_>> {
        let span = tracing::info_span!("live.wait_for_current", limit_ms = int(limit.as_millis()),);
        Box::pin(self.inner.wait_for_current(limit).instrument(span))
    }

    fn follow(&self, id: String, aircraft: BTreeSet<Icao24>) {
        self.inner.follow(id, aircraft);
    }

    fn follow_interval(&self) -> SignedDuration {
        self.inner.follow_interval()
    }

    fn wait_for_followed(&self, limit: Duration) -> Pin<Box<dyn Future<Output = ()> + Send + '_>> {
        let span =
            tracing::info_span!("live.wait_for_followed", limit_ms = int(limit.as_millis()),);
        Box::pin(self.inner.wait_for_followed(limit).instrument(span))
    }
}

/// A [`LiveTrail`] that traces each trail read as `live.trail`.
pub struct TracedLiveTrail {
    inner: Arc<dyn LiveTrail>,
}

impl TracedLiveTrail {
    /// Traces `inner`.
    pub fn new(inner: Arc<dyn LiveTrail>) -> Self {
        Self { inner }
    }
}

impl LiveTrail for TracedLiveTrail {
    fn trail_after(&self, icao24: Icao24, after: Timestamp) -> Vec<TrailPoint> {
        let span = tracing::info_span!("live.trail", icao24 = %icao24, points = Empty);
        let _entered = span.enter();
        let trail = self.inner.trail_after(icao24, after);
        span.record("points", int(trail.len()));
        trail
    }
}

/// A [`LiveLookup`] that traces each lookup as `live.lookup`.
pub struct TracedLiveLookup {
    inner: Arc<dyn LiveLookup>,
}

impl TracedLiveLookup {
    /// Traces `inner`.
    pub fn new(inner: Arc<dyn LiveLookup>) -> Self {
        Self { inner }
    }
}

impl LiveLookup for TracedLiveLookup {
    fn current(&self, icao24: Icao24) -> Option<LiveFlight> {
        let span = tracing::info_span!("live.lookup", icao24 = %icao24, live = Empty);
        let _entered = span.enter();
        let flight = self.inner.current(icao24);
        span.record("live", flight.is_some());
        flight
    }
}

/// A [`TraceSource`] that traces each ADSB.lol history request as
/// `adsblol.trace`.
#[derive(Debug)]
pub struct TracedTraceSource<S> {
    inner: S,
}

impl<S: TraceSource> TracedTraceSource<S> {
    /// Traces `inner`.
    pub fn new(inner: S) -> Self {
        Self { inner }
    }
}

impl<S: TraceSource> TraceSource for TracedTraceSource<S> {
    fn trace(
        &self,
        icao24: Icao24,
        span: TraceSpan,
    ) -> Pin<Box<dyn Future<Output = Result<Option<Trace>, adsblol::Error>> + Send + '_>> {
        let request = tracing::info_span!(
            "adsblol.trace",
            otel.kind = "client",
            otel.status_code = Empty,
            icao24 = %icao24,
            found = Empty,
            error = Empty,
        );
        let sent = self.inner.trace(icao24, span).instrument(request.clone());
        Box::pin(async move {
            let result = sent.await;
            match &result {
                Ok(trace) => request.record("found", trace.is_some()),
                Err(error) => {
                    request.record("otel.status_code", "ERROR");
                    request.record("error", display(error))
                }
            };
            result
        })
    }

    fn daily_request_limit(&self) -> u32 {
        self.inner.daily_request_limit()
    }

    fn remaining_requests(&self) -> u32 {
        self.inner.remaining_requests()
    }
}

/// A [`RouteSource`] that traces each ADSB.lol route request as
/// `adsblol.routeset`.
#[derive(Debug)]
pub struct TracedRouteSource<S> {
    inner: S,
}

impl<S: RouteSource> TracedRouteSource<S> {
    /// Traces `inner`.
    pub fn new(inner: S) -> Self {
        Self { inner }
    }
}

impl<S: RouteSource> RouteSource for TracedRouteSource<S> {
    fn routeset<'a>(
        &'a self,
        planes: &'a [RouteQuery],
    ) -> Pin<Box<dyn Future<Output = Result<Vec<FlightRoute>, adsblol::Error>> + Send + 'a>> {
        let request = tracing::info_span!(
            "adsblol.routeset",
            otel.kind = "client",
            otel.status_code = Empty,
            planes = int(planes.len()),
            routes = Empty,
            error = Empty,
        );
        let sent = self.inner.routeset(planes).instrument(request.clone());
        Box::pin(async move {
            let result = sent.await;
            match &result {
                Ok(routes) => request.record("routes", int(routes.len())),
                Err(error) => {
                    request.record("otel.status_code", "ERROR");
                    request.record("error", display(error))
                }
            };
            result
        })
    }
}
