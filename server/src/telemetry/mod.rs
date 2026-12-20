//! Distributed tracing: OpenTelemetry spans, exported over OTLP.
//!
//! Tracing is off unless the binary turns it on. When it is off, none of
//! this module runs: no exporter, no extra spans, no relay route.
//!
//! The rest of the crate holds no span code. Every span here comes from a
//! `Traced*` adapter: it implements the same port as the real adapter, holds
//! that adapter, delegates each call to it unchanged and only opens a span
//! around the call. The binary picks the traced adapters when tracing is on.
//!
//! - [`export`](Telemetry): the tracer provider, its OTLP/HTTP exporter and
//!   the `tracing` layer that feeds it.
//! - [`traced_router`]: the request span. It continues the trace of the
//!   W3C `traceparent` header that the browser sends.
//! - [`TracedStatesSource`], [`TracedLiveData`]: one trace per OpenSky poll,
//!   `live.poll` → `opensky.states` → `store.ingest`.
//! - [`TracedLiveFeed`], [`TracedLiveTrail`], [`TracedLiveLookup`],
//!   [`TracedTraceSource`], [`TracedRouteSource`]: child spans of a request,
//!   for store reads and ADSB.lol calls.
//! - [`Relay`]: forwards the browser's OTLP spans to the same endpoint, with
//!   the credentials kept on the server.
//!
//! `docs/opentelemetry.md` describes the whole design, client included.

mod api;
mod export;
mod http;
mod live;
mod relay;

pub use api::{
    TracedLiveFeed, TracedLiveLookup, TracedLiveTrail, TracedRouteSource, TracedTraceSource,
};
pub use export::{ExportError, ExportSettings, Telemetry};
pub use http::traced_router;
pub use live::{PollSpans, TracedLiveData, TracedStatesSource};
pub use relay::{RELAY_PATH, Relay};

/// A count or size as an `i64` span attribute. `tracing-opentelemetry`
/// exports unsigned values as strings, so every number goes through here.
fn int(n: impl TryInto<i64>) -> i64 {
    n.try_into().unwrap_or(i64::MAX)
}
