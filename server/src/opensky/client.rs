//! The OpenSky HTTP client.

use std::fmt;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

use jiff::{SignedDuration, Timestamp};
use reqwest::StatusCode;
use reqwest::header::HeaderMap;
use url::Url;

use super::auth::{AccessToken, Credentials, TokenProvider};
use super::dto;
use super::error::{Error, truncate};
use super::types::{Area, At, Bucket, StatesQuery};
use crate::domain::{Icao24, Snapshot, Track};

const DEFAULT_API_BASE_URL: &str = "https://opensky-network.org/api/";
const DEFAULT_TOKEN_URL: &str =
    "https://auth.opensky-network.org/auth/realms/opensky-network/protocol/openid-connect/token";
const DEFAULT_TIMEOUT: Duration = Duration::from_secs(30);
const HISTORY_WINDOW: SignedDuration = SignedDuration::from_hours(1);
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
    http: reqwest::Client,
    api_base_url: Url,
    auth: TokenProvider,
    credits: Mutex<Credits>,
}

#[derive(Default)]
struct Credits {
    states: Option<u32>,
    tracks: Option<u32>,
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
        let mut params = vec![("extended", "1".to_owned())];
        if let Area::Region(bbox) = query.area {
            params.extend([
                ("lamin", bbox.south().degrees().to_string()),
                ("lomin", bbox.west().degrees().to_string()),
                ("lamax", bbox.north().degrees().to_string()),
                ("lomax", bbox.east().degrees().to_string()),
            ]);
        }
        if let At::Time(requested) = query.at {
            let now = Timestamp::now();
            if requested > now || requested < now - HISTORY_WINDOW {
                return Err(Error::TimeOutOfRange { requested });
            }
            params.push(("time", requested.as_second().to_string()));
        }

        match self.get(Bucket::States, "states/all", &params).await {
            Ok(Some(body)) => dto::decode_snapshot(&body).map_err(|e| Error::Decode(Box::new(e))),
            Ok(None) => Err(Error::Provider {
                status: StatusCode::NOT_FOUND.as_u16(),
                message: "no state vectors returned".to_owned(),
            }),
            // OpenSky answers 403 for history it won't serve, e.g. under clock skew.
            Err(error @ Error::Provider { status: 403, .. }) => match query.at {
                At::Time(requested) => Err(Error::TimeOutOfRange { requested }),
                At::Latest => Err(error),
            },
            Err(error) => Err(error),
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
        match self.get(Bucket::Tracks, "tracks/all", &params).await? {
            Some(body) => dto::decode_track(&body).map_err(|e| Error::Decode(Box::new(e))),
            None => Ok(None),
        }
    }

    /// The bucket's remaining credits as of the last response that reported
    /// them, or `None` before any did.
    #[must_use]
    pub fn remaining_credits(&self, bucket: Bucket) -> Option<u32> {
        let credits = self
            .inner
            .credits
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        match bucket {
            Bucket::States => credits.states,
            Bucket::Tracks => credits.tracks,
        }
    }

    //TODO: I just don't like this. too little separation of concerns
    /// Sends an authenticated GET, retrying once with a new token on 401.
    /// Returns the body on success and `None` on 404.
    async fn get(
        &self,
        bucket: Bucket,
        path: &str,
        params: &[(&str, String)],
    ) -> Result<Option<Vec<u8>>, Error> {
        let url = self
            .inner
            .api_base_url
            .join(path)
            .map_err(|e| Error::Configuration(e.to_string()))?;
        let started = Instant::now();

        let token = self.inner.auth.token().await?;
        let mut response = self.send(&url, params, &token).await?;
        if response.status() == StatusCode::UNAUTHORIZED {
            tracing::debug!("access token rejected; refreshing");
            let token = self.inner.auth.refresh(&token).await?;
            response = self.send(&url, params, &token).await?;
            if response.status() == StatusCode::UNAUTHORIZED {
                return Err(Error::Unauthorized);
            }
        }

        let status = response.status();
        let remaining = self.record_credits(bucket, response.headers());
        tracing::debug!(
            %bucket,
            status = status.as_u16(),
            elapsed_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX),
            credits_remaining = remaining,
            "OpenSky response",
        );

        if status == StatusCode::TOO_MANY_REQUESTS {
            let retry_after = header_u64(response.headers(), "x-rate-limit-retry-after-seconds")
                .map(Duration::from_secs);
            tracing::warn!(%bucket, ?retry_after, "OpenSky credits exhausted");
            return Err(Error::RateLimited {
                bucket,
                retry_after,
            });
        }
        if status == StatusCode::NOT_FOUND {
            return Ok(None);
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

    async fn send(
        &self,
        url: &Url,
        params: &[(&str, String)],
        token: &AccessToken,
    ) -> Result<reqwest::Response, Error> {
        self.inner
            .http
            .get(url.clone())
            .query(params)
            .bearer_auth(token.secret())
            .send()
            .await
            .map_err(|e| Error::Transport(Box::new(e)))
    }

    fn record_credits(&self, bucket: Bucket, headers: &HeaderMap) -> Option<u32> {
        let remaining = header_u64(headers, "x-rate-limit-remaining")
            .and_then(|value| u32::try_from(value).ok())?;
        let mut credits = self
            .inner
            .credits
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        match bucket {
            Bucket::States => credits.states = Some(remaining),
            Bucket::Tracks => credits.tracks = Some(remaining),
        }
        Some(remaining)
    }
}

impl fmt::Debug for Client {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Client")
            .field("api_base_url", &self.inner.api_base_url.as_str())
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

fn header_u64(headers: &HeaderMap, name: &str) -> Option<u64> {
    headers.get(name)?.to_str().ok()?.trim().parse().ok()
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
                auth: TokenProvider::new(http.clone(), token_url, self.credentials),
                http,
                api_base_url,
                credits: Mutex::default(),
            }),
        })
    }
}
