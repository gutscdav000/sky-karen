//! `GET /api/v1/stats`: statistics of the last global snapshot.
//!
//! The handler reads [`LatestStats`] from memory. It registers no viewer and
//! never asks for a poll, so opening the dashboard costs no credits.

use std::hash::{Hash, Hasher};

use axum::Json;
use axum::extract::{RawQuery, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use jiff::Timestamp;
use serde::Serialize;

use super::aircraft::source;
use super::live::{insert, matches};
use super::status::{ServerStatus, unix_seconds};
use super::{ApiError, AppState};
use crate::live::governor::Tier;
use crate::stats::Stats;

#[derive(Debug, Serialize)]
struct StatsBody<'a> {
    v: u8,
    server_time: f64,
    snapshot_time: f64,
    status: &'static str,
    attribution: [&'static str; 1],
    #[serde(flatten)]
    stats: &'a Stats,
}

pub(super) async fn get_stats(
    State(app): State<AppState>,
    RawQuery(query): RawQuery,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    if query.is_some_and(|q| !q.is_empty()) {
        return Err(ApiError::BadRequest(
            "the stats endpoint takes no query parameters".into(),
        ));
    }
    let server = app.status.status();
    let Some(stats) = app.stats.as_ref().and_then(|latest| latest.get()) else {
        return Err(no_stats(&server));
    };
    let health = server.health.as_str();
    let tag = etag(&stats, health);
    let mut response = if matches(&headers, &tag) {
        StatusCode::NOT_MODIFIED.into_response()
    } else {
        Json(StatsBody {
            v: 1,
            server_time: unix_seconds(Timestamp::now()),
            snapshot_time: unix_seconds(stats.snapshot_time),
            status: health,
            attribution: [source::OPENSKY],
            stats: &stats,
        })
        .into_response()
    };
    insert(&mut response, header::CACHE_CONTROL, "no-cache");
    insert(&mut response, header::ETAG, &tag);
    Ok(response)
}

/// The snapshot time is in the tag: epochs start again when the server does.
fn etag(stats: &Stats, health: &str) -> String {
    let mut hasher = std::hash::DefaultHasher::new();
    (stats.snapshot_time.as_nanosecond(), health).hash(&mut hasher);
    format!("\"{}-{:016x}\"", stats.epoch, hasher.finish())
}

fn no_stats(status: &ServerStatus) -> ApiError {
    let retry_after_s = status.intervals.overview_s;
    if status.tier == Tier::Exhausted.to_string() {
        ApiError::BudgetExhausted {
            message: "the OpenSky credit budget is spent and no snapshot is available".into(),
            retry_after_s,
        }
    } else {
        ApiError::UpstreamUnavailable {
            message: "there is no global snapshot yet".into(),
            retry_after_s,
        }
    }
}
