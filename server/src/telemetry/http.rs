//! The request span: one per HTTP request, a child of the caller's span when
//! the request carries a W3C `traceparent` header.

use std::net::SocketAddr;
use std::time::Duration;

use axum::Router;
use axum::extract::{ConnectInfo, MatchedPath};
use axum::http::{HeaderMap, Request, Response};
use opentelemetry::propagation::TextMapPropagator;
use opentelemetry_http::HeaderExtractor;
use opentelemetry_sdk::propagation::TraceContextPropagator;
use tower_http::trace::{DefaultOnResponse, OnResponse, TraceLayer};
use tracing::Span;
use tracing::field::Empty;
use tracing_opentelemetry::OpenTelemetrySpanExt;

use super::int;
use super::relay::RELAY_PATH;
use crate::api::LiveResponse;

/// Wraps `routes` (see [`crate::api::routes`]) in the traced request span
/// layer. The layer also logs each response, as the plain one does.
pub fn traced_router(routes: Router) -> Router {
    routes.layer(
        TraceLayer::new_for_http()
            .make_span_with(request_span)
            .on_response(record_response),
    )
}

/// The span of one request, named `GET /api/v1/live` and so on after the
/// matched route. The relay's own requests get no span: a trace of
/// exporting a trace is noise.
fn request_span<B>(request: &Request<B>) -> Span {
    let path = request.uri().path();
    if path == RELAY_PATH {
        return Span::none();
    }
    let method = request.method().as_str();
    let route = request
        .extensions()
        .get::<MatchedPath>()
        .map_or(path, MatchedPath::as_str);
    let span = tracing::info_span!(
        "http.request",
        otel.name = %format_args!("{method} {route}"),
        otel.kind = "server",
        otel.status_code = Empty,
        http.request.method = method,
        http.route = route,
        url.path = path,
        client.address = Empty,
        http.response.status_code = Empty,
        live.full = Empty,
        live.body_bytes = Empty,
    );
    if let Some(ip) = client_address(request.headers(), request.extensions().get()) {
        span.record("client.address", ip);
    }
    let parent = TraceContextPropagator::new().extract(&HeaderExtractor(request.headers()));
    // Fails only when the span is disabled; then there is nothing to link.
    let _ = span.set_parent(parent);
    span
}

/// Behind Cloudflare, the visitor's address is the one Cloudflare's
/// `CF-Connecting-IP` header names: the connection itself comes from the
/// proxy. Without the header (a local run), the connection's address.
fn client_address(headers: &HeaderMap, peer: Option<&ConnectInfo<SocketAddr>>) -> Option<String> {
    headers
        .get(CF_CONNECTING_IP)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|ip| ip.parse::<std::net::IpAddr>().is_ok())
        .map(str::to_owned)
        .or_else(|| peer.map(|ConnectInfo(addr)| addr.ip().to_string()))
}

const CF_CONNECTING_IP: &str = "cf-connecting-ip";

/// Records the status, and for `/live` what the response was.
fn record_response<B>(response: &Response<B>, latency: Duration, span: &Span) {
    let status = response.status();
    span.record("http.response.status_code", i64::from(status.as_u16()));
    if status.is_server_error() {
        span.record("otel.status_code", "ERROR");
    }
    if let Some(live) = response.extensions().get::<LiveResponse>() {
        span.record("live.full", live.full);
        span.record("live.body_bytes", int(live.body_bytes));
    }
    DefaultOnResponse::default().on_response(response, latency, span);
}
