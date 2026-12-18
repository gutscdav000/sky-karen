//! The ADSB.lol client: construction, and the two request paths the endpoints
//! share: [`Client::call`] for metered endpoints and [`Client::call_free`]
//! for free ones. The endpoints themselves live in `trace.rs` and
//! `routeset.rs`.

use std::fmt;
use std::num::NonZeroU32;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use jiff::Timestamp;
use reqwest::StatusCode;
use reqwest::header::HeaderMap;

use super::budget::Budget;
use super::error::{Error, truncate};
use super::http::{ApiKey, Http};
use crate::net::BaseUrl;

const DEFAULT_API_BASE_URL: &str = "https://api.adsb.lol/";
const DEFAULT_TIMEOUT: Duration = Duration::from_secs(30);
/// Free endpoints answer a user's click, so they give up quickly.
const DEFAULT_ROUTESET_TIMEOUT: Duration = Duration::from_secs(2);
/// How long free endpoints pause after a 429 that gave no `Retry-After`.
const DEFAULT_FREE_BACKOFF: Duration = Duration::from_secs(60);
/// ADSB.lol's daily quota without a key, per IP address.
const KEYLESS_DAILY_LIMIT: NonZeroU32 = NonZeroU32::new(500).unwrap();
/// ADSB.lol's daily quota for a free "adhoc" key.
const ADHOC_DAILY_LIMIT: NonZeroU32 = NonZeroU32::new(1_000).unwrap();
const USER_AGENT: &str = concat!("sky-karen/", env!("CARGO_PKG_VERSION"));

/// What to change from the client's defaults, which target the production
/// ADSB.lol API.
///
/// Every `None` means "use the default".
#[derive(Debug, Default)]
pub struct Settings {
    /// The API key; `None` for keyless access.
    pub api_key: Option<ApiKey>,
    /// The API base URL. Default `https://api.adsb.lol/`.
    pub api_base_url: Option<BaseUrl>,
    /// The per-request timeout. Default 30 seconds.
    pub timeout: Option<Duration>,
    /// Requests the client may send per 24-hour quota window. Default 1,000
    /// with a key (the free "adhoc" tier) and 500 without.
    pub daily_request_limit: Option<NonZeroU32>,
    /// The timeout of a [`Client::routeset`] request. Default 2 seconds.
    pub routeset_timeout: Option<Duration>,
}

/// A client for ADSB.lol's history endpoints and its free route lookup.
///
/// Cheap to clone; clones share the HTTP connection pool and the daily
/// request budget.
#[derive(Clone)]
pub struct Client {
    inner: Arc<Inner>,
}

struct Inner {
    http: Http,
    budget: Mutex<Budget>,
    routeset_timeout: Duration,
    /// Free endpoints send nothing before this instant, after a 429.
    free_paused_until: Mutex<Option<Instant>>,
}

impl Client {
    /// A client with `settings` applied over the defaults.
    ///
    /// # Errors
    /// [`Error::Configuration`] if the HTTP client cannot be created.
    pub fn new(settings: Settings) -> Result<Self, Error> {
        let Settings {
            api_key,
            api_base_url,
            timeout,
            daily_request_limit,
            routeset_timeout,
        } = settings;

        let limit = daily_request_limit.unwrap_or(if api_key.is_some() {
            ADHOC_DAILY_LIMIT
        } else {
            KEYLESS_DAILY_LIMIT
        });
        let http = reqwest::Client::builder()
            .timeout(timeout.unwrap_or(DEFAULT_TIMEOUT))
            .user_agent(USER_AGENT)
            .build()
            .map_err(|e| Error::Configuration(e.to_string()))?;

        Ok(Self {
            inner: Arc::new(Inner {
                http: Http::new(
                    http,
                    api_base_url.unwrap_or_else(production_base_url),
                    api_key,
                ),
                budget: Mutex::new(Budget::new(limit)),
                routeset_timeout: routeset_timeout.unwrap_or(DEFAULT_ROUTESET_TIMEOUT),
                free_paused_until: Mutex::new(None),
            }),
        })
    }

    /// Requests the client may still send in the current 24-hour quota window.
    ///
    /// This counts only this process's requests. ADSB.lol's own count can be
    /// lower, so [`Error::RateLimited`] remains possible.
    #[must_use]
    pub fn remaining_requests(&self) -> u32 {
        self.budget().remaining(Timestamp::now())
    }

    /// Requests the client may send per 24-hour quota window.
    #[must_use]
    pub fn daily_request_limit(&self) -> u32 {
        self.budget().limit()
    }

    fn budget(&self) -> MutexGuard<'_, Budget> {
        lock(&self.inner.budget)
    }

    pub(super) fn routeset_timeout(&self) -> Duration {
        self.inner.routeset_timeout
    }

    /// Sends one request and handles what is the same for every endpoint:
    /// spends one request from the budget before sending, logs, and turns
    /// 429 into [`Error::RateLimited`]. Every other status is left to the
    /// endpoint.
    pub(super) async fn call(&self, path: &str) -> Result<Reply, Error> {
        {
            let mut budget = self.budget();
            if let Err(resets_at) = budget.try_spend(Timestamp::now()) {
                return Err(Error::BudgetExhausted {
                    limit: budget.limit(),
                    resets_at,
                });
            }
        }

        let started = Instant::now();
        let response = self.inner.http.get(path).await;
        finish(response?, started).await
    }

    /// Sends one POST to a free endpoint: one that ADSB.lol does not count
    /// against the daily quota (`x-quota: free` in its schema). It spends
    /// nothing from the budget, so a click on the map never uses the quota
    /// that history needs.
    ///
    /// It still respects 429: after one, it sends nothing until the
    /// `Retry-After` time has passed (60 seconds if the header is missing)
    /// and returns [`Error::RateLimited`] with the time left instead.
    pub(super) async fn call_free(
        &self,
        path: &str,
        body: Vec<u8>,
        timeout: Duration,
    ) -> Result<Reply, Error> {
        let started = Instant::now();
        if let Some(retry_after) = self.free_pause_left(started) {
            return Err(Error::RateLimited {
                retry_after: Some(retry_after),
            });
        }
        let response = self.inner.http.post_json(path, body, timeout).await;
        let reply = finish(response?, started).await;
        if let Err(Error::RateLimited { retry_after }) = &reply {
            *lock(&self.inner.free_paused_until) =
                Some(Instant::now() + retry_after.unwrap_or(DEFAULT_FREE_BACKOFF));
        }
        reply
    }

    /// The time left in the pause after a 429, if one is running at `now`.
    fn free_pause_left(&self, now: Instant) -> Option<Duration> {
        let paused_until = (*lock(&self.inner.free_paused_until))?;
        let left = paused_until.saturating_duration_since(now);
        (!left.is_zero()).then_some(left)
    }
}

/// Logs a response and turns 429 into [`Error::RateLimited`]. Every other
/// status is left to the endpoint.
async fn finish(response: reqwest::Response, started: Instant) -> Result<Reply, Error> {
    let status = response.status();
    tracing::debug!(
        status = status.as_u16(),
        elapsed_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX),
        "ADSB.lol response",
    );

    if status == StatusCode::TOO_MANY_REQUESTS {
        let retry_after = header_u64(response.headers(), "retry-after").map(Duration::from_secs);
        tracing::warn!(?retry_after, "ADSB.lol quota exceeded");
        return Err(Error::RateLimited { retry_after });
    }
    let body = response
        .bytes()
        .await
        .map_err(|e| Error::Transport(Box::new(e)))?;
    Ok(Reply {
        status,
        body: body.to_vec(),
    })
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// A response that got past the key check and rate limiting. What its status
/// means is up to the endpoint that asked.
pub(super) struct Reply {
    pub(super) status: StatusCode,
    body: Vec<u8>,
}

impl Reply {
    /// The body of a 2xx response; any other status is [`Error::Provider`].
    pub(super) fn success(self) -> Result<Vec<u8>, Error> {
        if self.status.is_success() {
            Ok(self.body)
        } else {
            Err(Error::Provider {
                status: self.status.as_u16(),
                message: truncate(&String::from_utf8_lossy(&self.body)),
            })
        }
    }
}

impl fmt::Debug for Client {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Client")
            .field(
                "api_base_url",
                &self.inner.http.base_url().as_url().as_str(),
            )
            .field("has_api_key", &self.inner.http.has_api_key())
            .finish_non_exhaustive()
    }
}

fn production_base_url() -> BaseUrl {
    BaseUrl::parse(DEFAULT_API_BASE_URL).expect("the production URL is a valid base URL")
}

fn header_u64(headers: &HeaderMap, name: &str) -> Option<u64> {
    headers.get(name)?.to_str().ok()?.trim().parse().ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_production_url_is_a_valid_base_url() {
        assert_eq!(production_base_url().to_string(), DEFAULT_API_BASE_URL);
    }
}
