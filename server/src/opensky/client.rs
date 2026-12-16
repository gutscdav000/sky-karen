//! The OpenSky client: construction, the endpoints, and the request path
//! every endpoint shares.

use std::fmt;
use std::sync::Arc;
use std::time::{Duration, Instant};

use jiff::Timestamp;
use reqwest::StatusCode;
use url::Url;

use super::auth::{Credentials, TokenProvider};
use super::credits::{self, Bucket, CreditLedger};
use super::dto;
use super::error::{Error, truncate};
use super::http::Http;
use super::types::{At, StatesQuery};
use crate::domain::{Icao24, Snapshot, Track};

const DEFAULT_API_BASE_URL: &str = "https://opensky-network.org/api/";
const DEFAULT_TOKEN_URL: &str =
    "https://auth.opensky-network.org/auth/realms/opensky-network/protocol/openid-connect/token";
const DEFAULT_TIMEOUT: Duration = Duration::from_secs(30);
const USER_AGENT: &str = concat!("sky-karen/", env!("CARGO_PKG_VERSION"));

/// A client for the OpenSky Network REST API.
///
/// Cheap to clone; clones share the HTTP connection pool, the access token and
/// the credit balances.
#[derive(Clone)]
pub struct Client {
    inner: Arc<Inner>,
}

struct Inner {
    http: Http,
    credits: CreditLedger,
}

impl Client {
    /// A client for the production OpenSky API.
    ///
    /// # Errors
    /// [`Error::Configuration`] if the HTTP client cannot be created.
    pub fn new(credentials: Credentials) -> Result<Self, Error> {
        Self::builder(credentials).build()
    }

    /// Starts configuring a client.
    #[must_use]
    pub fn builder(credentials: Credentials) -> ClientBuilder {
        ClientBuilder {
            credentials,
            api_base_url: None,
            token_url: None,
            timeout: DEFAULT_TIMEOUT,
        }
    }

    /// Aircraft states for an area, now or up to one hour back.
    ///
    /// An aircraft's `last_position_at` is `None` when OpenSky received no
    /// position in the 15 seconds before the snapshot.
    ///
    /// Costs [`StatesQuery::cost`] credits from [`Bucket::States`].
    ///
    /// # Errors
    /// [`Error::TimeOutOfRange`] for a moment outside the last hour (checked
    /// before sending), plus the errors described on [`Error`].
    #[tracing::instrument(skip(self, query), fields(cost = query.cost()))]
    pub async fn states(&self, query: &StatesQuery) -> Result<Snapshot, Error> {
        query.check_window(Timestamp::now())?;
        let reply = self
            .call(Bucket::States, "states/all", &query.params())
            .await?;
        match (reply.status, query.at) {
            // OpenSky answers 403 for history it won't serve, e.g. under clock skew.
            (StatusCode::FORBIDDEN, At::Time(requested)) => {
                Err(Error::TimeOutOfRange { requested })
            }
            _ => dto::decode_snapshot(&reply.success()?).map_err(|e| Error::Decode(Box::new(e))),
        }
    }

    /// The path an aircraft has flown on its current flight, or `None` if
    /// OpenSky has no live track for it.
    ///
    /// Waypoints are sparse: OpenSky adds one when the track turns by more than
    /// 2.5°, the altitude changes by more than 100 m, the on-ground state
    /// changes, or 15 minutes pass.
    ///
    /// Costs 4 credits from [`Bucket::Tracks`].
    ///
    /// # Errors
    /// See [`Error`].
    #[tracing::instrument(skip(self), fields(%icao24))]
    pub async fn live_track(&self, icao24: Icao24) -> Result<Option<Track>, Error> {
        let params = [("icao24", icao24.to_string()), ("time", "0".to_owned())];
        let reply = self.call(Bucket::Tracks, "tracks/all", &params).await?;
        // OpenSky answers 404 when it has no live track for the aircraft.
        if reply.status == StatusCode::NOT_FOUND {
            return Ok(None);
        }
        dto::decode_track(&reply.success()?).map_err(|e| Error::Decode(Box::new(e)))
    }

    /// The bucket's remaining credits as of the last response that reported
    /// them, or `None` before any did.
    #[must_use]
    pub fn remaining_credits(&self, bucket: Bucket) -> Option<u32> {
        self.inner.credits.remaining(bucket)
    }

    /// Sends one request and handles what is the same for every endpoint:
    /// records the credit balance, logs, and turns 429 into
    /// [`Error::RateLimited`]. Every other status is left to the endpoint.
    async fn call(
        &self,
        bucket: Bucket,
        path: &str,
        params: &[(&str, String)],
    ) -> Result<Reply, Error> {
        let started = Instant::now();
        let response = self.inner.http.get(path, params).await?;
        let status = response.status();
        let remaining = self.inner.credits.record(bucket, response.headers());
        tracing::debug!(
            %bucket,
            status = status.as_u16(),
            elapsed_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX),
            credits_remaining = remaining,
            "OpenSky response",
        );

        if status == StatusCode::TOO_MANY_REQUESTS {
            return Err(credits::exhausted(bucket, response.headers()));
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
}

/// A response that got past authorization and rate limiting. What its status
/// means is up to the endpoint that asked.
struct Reply {
    status: StatusCode,
    body: Vec<u8>,
}

impl Reply {
    /// The body of a 2xx response; any other status is [`Error::Provider`].
    fn success(self) -> Result<Vec<u8>, Error> {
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
            .field("api_base_url", &self.inner.http.base_url().as_str())
            .finish_non_exhaustive()
    }
}

/// `url`, or the parsed `default` when it is `None`; either must be http(s).
fn http_url(url: Option<Url>, default: &str) -> Result<Url, Error> {
    let url = match url {
        Some(url) => url,
        None => Url::parse(default).map_err(|e| Error::Configuration(e.to_string()))?,
    };
    match url.scheme() {
        "http" | "https" => Ok(url),
        scheme => Err(Error::Configuration(format!(
            "expected an http or https URL, got scheme {scheme:?}"
        ))),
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

/// Configures a [`Client`]. Defaults target the production OpenSky API.
#[derive(Debug)]
pub struct ClientBuilder {
    credentials: Credentials,
    api_base_url: Option<Url>,
    token_url: Option<Url>,
    timeout: Duration,
}

impl ClientBuilder {
    /// Overrides the API base URL, for example to point at a test server.
    #[must_use]
    pub fn api_base_url(mut self, url: Url) -> Self {
        self.api_base_url = Some(url);
        self
    }

    /// Overrides the OAuth2 token endpoint.
    #[must_use]
    pub fn token_url(mut self, url: Url) -> Self {
        self.token_url = Some(url);
        self
    }

    /// Sets the per-request timeout (default 30 seconds).
    #[must_use]
    pub fn timeout(mut self, timeout: Duration) -> Self {
        self.timeout = timeout;
        self
    }

    /// Builds the client.
    ///
    /// # Errors
    /// [`Error::Configuration`] for a URL that is not http or https, or an
    /// HTTP client setup failure.
    pub fn build(self) -> Result<Client, Error> {
        let configuration = |e: &dyn fmt::Display| Error::Configuration(e.to_string());

        let api_base_url = with_trailing_slash(http_url(self.api_base_url, DEFAULT_API_BASE_URL)?);
        let token_url = http_url(self.token_url, DEFAULT_TOKEN_URL)?;

        let http = reqwest::Client::builder()
            .timeout(self.timeout)
            .user_agent(USER_AGENT)
            .build()
            .map_err(|e| configuration(&e))?;

        Ok(Client {
            inner: Arc::new(Inner {
                http: Http::new(
                    http.clone(),
                    api_base_url,
                    TokenProvider::new(http, token_url, self.credentials),
                ),
                credits: CreditLedger::default(),
            }),
        })
    }
}
