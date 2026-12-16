//! OpenSky's credit budgets and the balances it reports.

use std::collections::HashMap;
use std::fmt;
use std::sync::{Mutex, PoisonError};
use std::time::Duration;

use reqwest::header::HeaderMap;

use super::error::Error;

/// An OpenSky credit budget. Each bucket has its own daily allowance.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Bucket {
    /// Spent by [`Client::states`](super::Client::states).
    States,
    /// Spent by [`Client::live_track`](super::Client::live_track).
    Tracks,
}

impl fmt::Display for Bucket {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::States => "states",
            Self::Tracks => "tracks",
        })
    }
}

/// Remaining credits per bucket, as of the last response that reported them.
#[derive(Default)]
pub(super) struct CreditLedger {
    remaining: Mutex<HashMap<Bucket, u32>>,
}

impl CreditLedger {
    /// Stores the balance from `x-rate-limit-remaining`, if the response has
    /// one, and returns it.
    pub(super) fn record(&self, bucket: Bucket, headers: &HeaderMap) -> Option<u32> {
        let remaining = header_u64(headers, "x-rate-limit-remaining")
            .and_then(|value| u32::try_from(value).ok())?;
        self.lock().insert(bucket, remaining);
        Some(remaining)
    }

    /// The last recorded balance, or `None` before any response reported one.
    pub(super) fn remaining(&self, bucket: Bucket) -> Option<u32> {
        self.lock().get(&bucket).copied()
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<Bucket, u32>> {
        self.remaining
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
    }
}

/// The error for a 429: the bucket is empty, and OpenSky may say how long to
/// wait.
pub(super) fn exhausted(bucket: Bucket, headers: &HeaderMap) -> Error {
    let retry_after =
        header_u64(headers, "x-rate-limit-retry-after-seconds").map(Duration::from_secs);
    tracing::warn!(%bucket, ?retry_after, "OpenSky credits exhausted");
    Error::RateLimited {
        bucket,
        retry_after,
    }
}

fn header_u64(headers: &HeaderMap, name: &str) -> Option<u64> {
    headers.get(name)?.to_str().ok()?.trim().parse().ok()
}
