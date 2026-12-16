//! The ADSB.lol HTTP client.

use std::fmt;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

use jiff::Timestamp;
use reqwest::header::{HeaderMap, HeaderValue};
use reqwest::{StatusCode, Url};
use secrecy::{ExposeSecret, SecretString};

use super::budget::Budget;
use super::dto;
use super::error::{Error, truncate};
use super::types::{Trace, TraceSpan};
use crate::domain::Icao24;

const DEFAULT_API_BASE_URL: &str = "https://api.adsb.lol/";
const DEFAULT_TIMEOUT: Duration = Duration::from_secs(30);
/// ADSB.lol's daily quota without a key, per IP address.
const KEYLESS_DAILY_LIMIT: u32 = 500;
/// ADSB.lol's daily quota for a free "adhoc" key.
const ADHOC_DAILY_LIMIT: u32 = 1_000;
const API_KEY_HEADER: &str = "x-api-key";
const USER_AGENT: &str = concat!("sky-karen/", env!("CARGO_PKG_VERSION"));

/// An ADSB.lol API key. Its value never appears in `Debug` output.
#[derive(Clone)]
pub struct ApiKey(SecretString);

impl ApiKey {
    /// Wraps a key value.
    #[must_use]
    pub fn new(value: impl Into<String>) -> Self {
        Self(SecretString::from(value.into()))
    }
}

impl fmt::Debug for ApiKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("ApiKey([redacted])")
    }
}

/// A client for ADSB.lol's history endpoints.
///
/// Cheap to clone; clones share the HTTP connection pool and the daily
/// request budget.
#[derive(Clone)]
pub struct Client {
    inner: Arc<Inner>,
}

struct Inner {
    http: reqwest::Client,
    api_base_url: Url,
    api_key: Option<HeaderValue>,
    budget: Mutex<Budget>,
}

impl Client {
    /// A client for the production ADSB.lol API, with the given key or none.
    ///
    /// # Errors
    /// [`Error::Configuration`] if the HTTP client cannot be created.
    pub fn new(api_key: Option<ApiKey>) -> Result<Self, Error> {
        Self::builder(api_key).build()
    }

    /// Starts configuring a client.
    #[must_use]
    pub fn builder(api_key: Option<ApiKey>) -> ClientBuilder {
        ClientBuilder {
            api_key,
            api_base_url: None,
            timeout: DEFAULT_TIMEOUT,
            daily_request_limit: None,
        }
    }

    /// One aircraft's stored trace, or `None` if ADSB.lol has none.
    ///
    /// Spends one request from the daily budget, even when the answer is `None`.
    ///
    /// # Errors
    /// [`Error::BudgetExhausted`] before sending if the budget is spent, plus
    /// the errors described on [`Error`].
    #[tracing::instrument(skip(self), fields(%icao24))]
    pub async fn trace(&self, icao24: Icao24, span: TraceSpan) -> Result<Option<Trace>, Error> {
        let path = format!("1/trace/{}/{icao24}", span.path_segment());
        match self.get(&path).await? {
            Some(body) => dto::decode_trace(&body)
                .map(Some)
                .map_err(|e| Error::Decode(Box::new(e))),
            None => Ok(None),
        }
    }

    /// Requests the client may still send in the current 24-hour quota window.
    ///
    /// This counts only this process's requests. ADSB.lol's own count can be
    /// lower, so [`Error::RateLimited`] remains possible.
    #[must_use]
    pub fn remaining_requests(&self) -> u32 {
        self.budget().remaining(Timestamp::now())
    }

    fn budget(&self) -> std::sync::MutexGuard<'_, Budget> {
        self.inner
            .budget
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
    }

    /// Sends a GET. Returns the body on success and `None` on 404.
    async fn get(&self, path: &str) -> Result<Option<Vec<u8>>, Error> {
        let url = self
            .inner
            .api_base_url
            .join(path)
            .map_err(|e| Error::Configuration(e.to_string()))?;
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
        let mut request = self.inner.http.get(url);
        if let Some(key) = &self.inner.api_key {
            request = request.header(API_KEY_HEADER, key.clone());
        }
        let response = request
            .send()
            .await
            .map_err(|e| Error::Transport(Box::new(e)))?;

        let status = response.status();
        tracing::debug!(
            status = status.as_u16(),
            elapsed_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX),
            "ADSB.lol response",
        );

        match status {
            StatusCode::UNAUTHORIZED => return Err(Error::InvalidApiKey),
            StatusCode::TOO_MANY_REQUESTS => {
                let retry_after =
                    header_u64(response.headers(), "retry-after").map(Duration::from_secs);
                tracing::warn!(?retry_after, "ADSB.lol quota exceeded");
                return Err(Error::RateLimited { retry_after });
            }
            StatusCode::NOT_FOUND => return Ok(None),
            _ => {}
        }

        let body = response
            .bytes()
            .await
            .map_err(|e| Error::Transport(Box::new(e)))?;
        if status.is_success() {
            Ok(Some(body.to_vec()))
        } else {
            Err(Error::Provider {
                status: status.as_u16(),
                message: truncate(&String::from_utf8_lossy(&body)),
            })
        }
    }
}

impl fmt::Debug for Client {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Client")
            .field("api_base_url", &self.inner.api_base_url.as_str())
            .field("has_api_key", &self.inner.api_key.is_some())
            .finish_non_exhaustive()
    }
}

fn header_u64(headers: &HeaderMap, name: &str) -> Option<u64> {
    headers.get(name)?.to_str().ok()?.trim().parse().ok()
}

/// Configures a [`Client`]. Defaults target the production ADSB.lol API.
#[derive(Debug)]
pub struct ClientBuilder {
    api_key: Option<ApiKey>,
    api_base_url: Option<Url>,
    timeout: Duration,
    daily_request_limit: Option<u32>,
}

impl ClientBuilder {
    /// Overrides the API base URL, for example to point at a test server.
    #[must_use]
    pub fn api_base_url(mut self, url: Url) -> Self {
        self.api_base_url = Some(url);
        self
    }

    /// Sets the per-request timeout (default 30 seconds).
    #[must_use]
    pub fn timeout(mut self, timeout: Duration) -> Self {
        self.timeout = timeout;
        self
    }

    /// Sets how many requests the client may send per 24-hour quota window.
    /// Defaults to 1,000 with a key (the free "adhoc" tier) and 500 without.
    #[must_use]
    pub fn daily_request_limit(mut self, limit: u32) -> Self {
        self.daily_request_limit = Some(limit);
        self
    }

    /// Builds the client.
    ///
    /// # Errors
    /// [`Error::Configuration`] for a URL that is not http(s), an API key that cannot be
    /// sent as a header, or an HTTP client setup failure.
    pub fn build(self) -> Result<Client, Error> {
        let configuration = |e: &dyn fmt::Display| Error::Configuration(e.to_string());

        let api_base_url = match self.api_base_url {
            Some(url) => url,
            None => Url::parse(DEFAULT_API_BASE_URL).map_err(|e| configuration(&e))?,
        };
        if !matches!(api_base_url.scheme(), "http" | "https") {
            return Err(Error::Configuration(format!(
                "expected an http or https URL, got scheme {:?}",
                api_base_url.scheme()
            )));
        }
        let api_base_url = with_trailing_slash(api_base_url);

        let api_key = self
            .api_key
            .map(|key| {
                let mut value = HeaderValue::from_str(key.0.expose_secret()).map_err(|_| {
                    Error::Configuration("the API key contains invalid characters".to_owned())
                })?;
                value.set_sensitive(true);
                Ok::<_, Error>(value)
            })
            .transpose()?;
        let limit = self.daily_request_limit.unwrap_or(if api_key.is_some() {
            ADHOC_DAILY_LIMIT
        } else {
            KEYLESS_DAILY_LIMIT
        });

        let http = reqwest::Client::builder()
            .timeout(self.timeout)
            .user_agent(USER_AGENT)
            .build()
            .map_err(|e| configuration(&e))?;

        Ok(Client {
            inner: Arc::new(Inner {
                http,
                api_base_url,
                api_key,
                budget: Mutex::new(Budget::new(limit)),
            }),
        })
    }
}

/// A trailing slash makes `Url::join` append paths instead of replacing the
/// last segment.
fn with_trailing_slash(mut url: Url) -> Url {
    if !url.path().ends_with('/') {
        let path = format!("{}/", url.path());
        url.set_path(&path);
    }
    url
}
