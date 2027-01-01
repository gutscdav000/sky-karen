//! Process configuration, read from environment variables.
//!
//! Every variable is read once, up front, by [`Config::from_env`]. All
//! problems are collected and reported together, and nothing else in the
//! program reads the environment.
//!
//! | Variable | Required | Meaning |
//! |---|---|---|
//! | `OPENSKY_CLIENT_ID` | yes | OpenSky API client ID |
//! | `OPENSKY_CLIENT_SECRET` | yes | OpenSky API client secret |
//! | `OPENSKY_API_BASE_URL` | no | Override the OpenSky API base URL |
//! | `OPENSKY_TOKEN_URL` | no | Override the OpenSky OAuth2 token URL |
//! | `OPENSKY_TIMEOUT_SECS` | no | Per-request timeout, a positive integer |
//! | `ADSB_LOL_API_KEY` | no | ADSB.lol API key; unset or empty means keyless access |
//! | `ADSB_LOL_API_BASE_URL` | no | Override the ADSB.lol API base URL |
//! | `ADSB_LOL_TIMEOUT_SECS` | no | Per-request timeout, a positive integer |
//! | `ADSB_LOL_DAILY_REQUEST_LIMIT` | no | Requests allowed per 24-hour quota window |
//! | `ADSB_LOL_ROUTESET_TIMEOUT_MS` | no | Timeout of the free route lookup for `/aircraft`, in milliseconds (default 2000) |
//! | `ROUTESET_CACHE_TTL_SECS` | no | How long `/aircraft` reuses a route lookup per callsign (default 21600, 6 hours) |
//! | `ROUTESET_CACHE_CAPACITY` | no | How many callsigns the route lookup cache holds (default 256) |
//! | `TRACE_CACHE_CAPACITY` | no | How many aircraft the `/aircraft/{icao24}/trace` cache holds, expired traces included (default 64) |
//! | `LIVE_OVERVIEW_INTERVAL_SECS` | no | Seconds between global polls at the full rate, at least 5 (default 30) |
//! | `LIVE_FOCUS_INTERVAL_SECS` | no | Seconds between focus-box polls at the full rate, at least 5 (default 10) |
//! | `LIVE_CREDIT_RESERVE` | no | OpenSky states credits that scheduled polls never use, below the daily budget (default 400) |
//! | `LIVE_IDLE_TIMEOUT_SECS` | no | Seconds after which an unseen viewer stops counting, a positive integer (default 90); never less than 1.25 times the current overview interval |
//! | `LIVE_MAX_POSITION_AGE_SECS` | no | Oldest position the store accepts, in seconds, a positive integer (default 60) |
//! | `RATE_LIMIT_CLIENT` | no | Requests of one client address, as `<per minute>:<burst>` (default `300:120`) |
//! | `RATE_LIMIT_CLIENT_LOOKUPS` | no | Details and history requests of one client address (default `60:60`) |
//! | `RATE_LIMIT_TOTAL` | no | Requests of all clients together (default `3000:600`) |
//! | `RATE_LIMIT_TOTAL_LOOKUPS` | no | Details and history requests of all clients together (default `600:300`) |
//! | `RATE_LIMIT_MAX_CLIENTS` | no | Most client addresses the limits track at once (default 4096) |
//! | `HTTP_BIND_ADDR` | no | Address the HTTP server listens on (default `127.0.0.1:8080`) |
//! | `ENRICHMENT_DATA_DIR` | no | Folder of static enrichment data from `just enrichment-data` (default `data`, relative to the working directory, so `server/data` under `just serve`) |
//! | `LOG_FORMAT` | no | `text` (default) or `json` |
//! | `RUST_LOG` | no | Log filter directives (default `warn`) |
//! | `OTEL_TRACES_EXPORTER` | no | `otlp` turns tracing on; `none` (default) leaves it off |
//! | `OTEL_EXPORTER_OTLP_ENDPOINT` | with `otlp` | OTLP/HTTP base URL; spans go to `<endpoint>/v1/traces` |
//! | `OTEL_EXPORTER_OTLP_HEADERS` | no | Secret export headers, `name=value,...` with percent-encoded values |
//! | `OTEL_TRACES_SAMPLER_ARG` | no | Share of server-started traces kept, 0 to 1 (default 1); browser traces keep the browser's decision |

use std::env::VarError;
use std::fmt;
use std::net::SocketAddr;
use std::num::{NonZeroU32, NonZeroUsize};
use std::path::PathBuf;
use std::time::Duration;

use thiserror::Error;
use tracing_subscriber::EnvFilter;
use url::Url;

use jiff::SignedDuration;
use secrecy::SecretString;
use sky_karen::adsblol::{self, ApiKey};
use sky_karen::api::{Rate, RateLimits, RoutesetCacheSettings, TraceCacheSettings};
use sky_karen::live::LiveConfig;
use sky_karen::live::governor::{GovernorConfig, MIN_INTERVAL};
use sky_karen::net::BaseUrl;
use sky_karen::opensky::Credentials;
use sky_karen::telemetry::ExportSettings;

const DEFAULT_LOG_FILTER: &str = "warn";
const DEFAULT_HTTP_BIND_ADDR: &str = "127.0.0.1:8080";
const DEFAULT_ENRICHMENT_DATA_DIR: &str = "data";

/// Everything the program reads from its environment.
#[derive(Debug)]
pub(crate) struct Config {
    /// How to reach OpenSky.
    pub opensky: OpenSkyConfig,
    /// How to reach ADSB.lol. Every value in it is already checked.
    pub adsblol: adsblol::Settings,
    /// How `/aircraft` caches ADSB.lol route lookups.
    pub routeset_cache: RoutesetCacheSettings,
    /// How `/aircraft/{icao24}/trace` caches ADSB.lol traces.
    pub trace_cache: TraceCacheSettings,
    /// Live polling and store settings. Every value in it is already checked.
    pub live: LiveConfig,
    /// How many requests the HTTP API answers.
    pub rate_limits: RateLimits,
    /// Where the HTTP server listens.
    pub http_bind_addr: SocketAddr,
    /// The folder `just enrichment-data` fills: aircraft, routes, airports.
    /// Relative paths are relative to the working directory.
    pub enrichment_data_dir: PathBuf,
    /// How to log.
    pub logging: LoggingConfig,
    /// Where to export spans; `None` while tracing is off.
    pub tracing: Option<ExportSettings>,
}

/// Settings for the OpenSky client.
///
/// `None` means "use the client's own default".
#[derive(Debug)]
pub(crate) struct OpenSkyConfig {
    /// The API client ID and secret.
    pub credentials: Credentials,
    /// Replacement for the production API base URL.
    pub api_base_url: Option<Url>,
    /// Replacement for the production OAuth2 token URL.
    pub token_url: Option<Url>,
    /// Replacement for the default per-request timeout.
    pub timeout: Option<Duration>,
}

/// Settings for log output. Logs always go to stderr.
#[derive(Debug)]
pub(crate) struct LoggingConfig {
    /// How each event is rendered.
    pub format: LogFormat,
    /// Which events are kept.
    pub filter: EnvFilter,
}

/// How log events are rendered.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum LogFormat {
    /// Human-readable lines.
    Text,
    /// One JSON object per event.
    Json,
}

/// One variable that is missing or unusable.
#[derive(Debug, Error, PartialEq, Eq)]
#[error("{variable}: {reason}")]
pub(crate) struct Problem {
    /// The variable's name.
    pub variable: &'static str,
    /// What is wrong with it. Never contains a secret value.
    pub reason: String,
}

/// Every problem found in the environment.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct ConfigError {
    /// At least one problem, in the order the variables are documented.
    pub problems: Vec<Problem>,
}

impl fmt::Display for ConfigError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "invalid configuration")?;
        for problem in &self.problems {
            write!(f, "\n  - {problem}")?;
        }
        Ok(())
    }
}

impl std::error::Error for ConfigError {}

impl Config {
    /// Reads the process environment.
    ///
    /// # Errors
    ///
    /// Returns every missing or invalid variable at once.
    pub(crate) fn from_env() -> Result<Self, ConfigError> {
        Self::from_lookup(|name| std::env::var(name))
    }

    /// Reads variables through `lookup`, which has the signature of
    /// [`std::env::var`]. Empty values count as missing. Separate from
    /// [`Config::from_env`] so tests can supply variables.
    fn from_lookup(lookup: impl Fn(&str) -> Result<String, VarError>) -> Result<Self, ConfigError> {
        let mut reader = Reader {
            lookup,
            problems: Vec::new(),
        };

        let client_id = reader.required("OPENSKY_CLIENT_ID");
        let client_secret = reader.required("OPENSKY_CLIENT_SECRET");
        let api_base_url = reader.optional_parsed("OPENSKY_API_BASE_URL", parse_url);
        let token_url = reader.optional_parsed("OPENSKY_TOKEN_URL", parse_url);
        let timeout = reader.optional_parsed("OPENSKY_TIMEOUT_SECS", parse_timeout);
        let adsblol = adsblol::Settings {
            api_key: reader.optional_parsed("ADSB_LOL_API_KEY", parse_api_key),
            api_base_url: reader.optional_parsed("ADSB_LOL_API_BASE_URL", parse_base_url),
            timeout: reader.optional_parsed("ADSB_LOL_TIMEOUT_SECS", parse_timeout),
            daily_request_limit: reader
                .optional_parsed("ADSB_LOL_DAILY_REQUEST_LIMIT", parse_request_limit),
            routeset_timeout: reader
                .optional_parsed("ADSB_LOL_ROUTESET_TIMEOUT_MS", parse_timeout_ms),
        };
        let cache_defaults = RoutesetCacheSettings::default();
        let routeset_cache = RoutesetCacheSettings {
            ttl: reader
                .optional_parsed("ROUTESET_CACHE_TTL_SECS", parse_timeout)
                .unwrap_or(cache_defaults.ttl),
            capacity: reader
                .optional_parsed("ROUTESET_CACHE_CAPACITY", parse_capacity)
                .unwrap_or(cache_defaults.capacity),
        };
        let trace_defaults = TraceCacheSettings::default();
        let trace_cache = TraceCacheSettings {
            capacity: reader
                .optional_parsed("TRACE_CACHE_CAPACITY", parse_capacity)
                .unwrap_or(trace_defaults.capacity),
            ..trace_defaults
        };
        let live = read_live(&mut reader);
        let rate_limits = read_rate_limits(&mut reader);
        let http_bind_addr = reader
            .optional_parsed("HTTP_BIND_ADDR", parse_socket_addr)
            .unwrap_or_else(default_http_bind_addr);
        let enrichment_data_dir = reader
            .optional("ENRICHMENT_DATA_DIR")
            .map_or_else(|| PathBuf::from(DEFAULT_ENRICHMENT_DATA_DIR), PathBuf::from);
        let format = reader
            .optional_parsed("LOG_FORMAT", parse_log_format)
            .unwrap_or(LogFormat::Text);
        let tracing = read_tracing(&mut reader);
        let filter = reader.optional("RUST_LOG");
        let filter = match filter {
            Some(value) => reader.parsed("RUST_LOG", &value, parse_filter),
            None => Some(EnvFilter::new(DEFAULT_LOG_FILTER)),
        };

        match (client_id, client_secret, filter, reader.problems) {
            (Some(id), Some(secret), Some(filter), problems) if problems.is_empty() => Ok(Self {
                opensky: OpenSkyConfig {
                    credentials: Credentials::new(id, secret),
                    api_base_url,
                    token_url,
                    timeout,
                },
                adsblol,
                routeset_cache,
                trace_cache,
                live,
                rate_limits,
                http_bind_addr,
                enrichment_data_dir,
                logging: LoggingConfig { format, filter },
                tracing,
            }),
            (.., problems) => Err(ConfigError { problems }),
        }
    }
}

/// The export settings when `OTEL_TRACES_EXPORTER` is `otlp`; `None` when it
/// is unset or `none`.
fn read_tracing<F: Fn(&str) -> Result<String, VarError>>(
    reader: &mut Reader<F>,
) -> Option<ExportSettings> {
    let on = reader
        .optional_parsed("OTEL_TRACES_EXPORTER", parse_exporter)
        .unwrap_or(false);
    // Read even when off, so a malformed value is reported either way.
    let headers = reader
        .optional_parsed("OTEL_EXPORTER_OTLP_HEADERS", parse_otlp_headers)
        .unwrap_or_default();
    let sample_ratio = reader
        .optional_parsed("OTEL_TRACES_SAMPLER_ARG", parse_ratio)
        .unwrap_or(1.0);
    let endpoint = if on {
        reader.required("OTEL_EXPORTER_OTLP_ENDPOINT")
    } else {
        reader.optional("OTEL_EXPORTER_OTLP_ENDPOINT")
    };
    let endpoint =
        endpoint.and_then(|v| reader.parsed("OTEL_EXPORTER_OTLP_ENDPOINT", &v, parse_url));
    let endpoint = endpoint.filter(|_| on)?;
    Some(ExportSettings {
        endpoint,
        headers,
        sample_ratio,
    })
}

fn parse_exporter(value: &str) -> Result<bool, String> {
    match value {
        "otlp" => Ok(true),
        "none" => Ok(false),
        _ => Err(format!("expected \"otlp\" or \"none\", got {value:?}")),
    }
}

/// `name=value` pairs separated by commas, values percent-encoded, as the
/// OpenTelemetry specification defines `OTEL_EXPORTER_OTLP_HEADERS`. The
/// error never repeats a value: values are secret.
fn parse_otlp_headers(value: &str) -> Result<Vec<(String, SecretString)>, String> {
    value
        .split(',')
        .filter(|pair| !pair.trim().is_empty())
        .enumerate()
        .map(|(index, pair)| {
            let (name, value) = pair
                .split_once('=')
                .ok_or_else(|| format!("entry {} is not name=value", index + 1))?;
            let bad = || format!("entry {} is not valid percent-encoded UTF-8", index + 1);
            let name = percent_decode(name.trim()).ok_or_else(bad)?;
            if name.is_empty() {
                return Err(format!("entry {} has an empty name", index + 1));
            }
            let value = percent_decode(value.trim()).ok_or_else(bad)?;
            Ok((name, SecretString::from(value)))
        })
        .collect()
}

/// Decodes `%XX` escapes and nothing else: a `+` stays a `+`, as base64
/// tokens need. `None` for a broken escape or bytes that are not UTF-8.
fn percent_decode(text: &str) -> Option<String> {
    let mut bytes = Vec::with_capacity(text.len());
    let mut rest = text.as_bytes();
    while let Some((&byte, tail)) = rest.split_first() {
        if byte == b'%' {
            let hex = std::str::from_utf8(tail.get(..2)?).ok()?;
            bytes.push(u8::from_str_radix(hex, 16).ok()?);
            rest = &tail[2..];
        } else {
            bytes.push(byte);
            rest = tail;
        }
    }
    String::from_utf8(bytes).ok()
}

fn parse_ratio(value: &str) -> Result<f64, String> {
    value
        .parse::<f64>()
        .ok()
        .filter(|ratio| (0.0..=1.0).contains(ratio))
        .ok_or_else(|| format!("expected a number from 0 to 1, got {value:?}"))
}

/// The live settings: defaults, with each variable that is set applied.
fn read_live<F: Fn(&str) -> Result<String, VarError>>(reader: &mut Reader<F>) -> LiveConfig {
    let mut live = LiveConfig::default();
    let governor = &mut live.governor;
    if let Some(interval) = reader.optional_parsed("LIVE_OVERVIEW_INTERVAL_SECS", parse_interval) {
        governor.overview_interval = interval;
    }
    if let Some(interval) = reader.optional_parsed("LIVE_FOCUS_INTERVAL_SECS", parse_interval) {
        governor.focus_interval = interval;
    }
    if let Some(reserve) = reader.optional_parsed("LIVE_CREDIT_RESERVE", parse_reserve) {
        governor.reserve = reserve;
    }
    if let Some(timeout) = reader.optional_parsed("LIVE_IDLE_TIMEOUT_SECS", parse_positive_secs) {
        governor.idle_timeout = timeout;
    }
    if let Some(age) = reader.optional_parsed("LIVE_MAX_POSITION_AGE_SECS", parse_positive_secs) {
        live.store.max_position_age = age;
    }
    // The checks above cover every variable; this catches a combination
    // the governor still rejects.
    if let Err(error) = live.governor.validate() {
        reader.problem("LIVE_*", error.to_string());
    }
    live
}

/// The request limits: defaults, with each variable that is set applied.
fn read_rate_limits<F: Fn(&str) -> Result<String, VarError>>(reader: &mut Reader<F>) -> RateLimits {
    let defaults = RateLimits::default();
    let mut rate = |name, default| reader.optional_parsed(name, parse_rate).unwrap_or(default);
    RateLimits {
        client: rate("RATE_LIMIT_CLIENT", defaults.client),
        client_lookups: rate("RATE_LIMIT_CLIENT_LOOKUPS", defaults.client_lookups),
        total: rate("RATE_LIMIT_TOTAL", defaults.total),
        total_lookups: rate("RATE_LIMIT_TOTAL_LOOKUPS", defaults.total_lookups),
        max_clients: reader
            .optional_parsed("RATE_LIMIT_MAX_CLIENTS", parse_capacity)
            .unwrap_or(defaults.max_clients),
    }
}

/// `<requests per minute>:<burst>`, both positive integers.
fn parse_rate(value: &str) -> Result<Rate, String> {
    value
        .split_once(':')
        .and_then(|(per_minute, burst)| Rate::new(per_minute.parse().ok()?, burst.parse().ok()?))
        .ok_or_else(|| {
            format!("expected <requests per minute>:<burst> such as 300:120, got {value:?}")
        })
}

fn parse_secs(value: &str) -> Result<SignedDuration, String> {
    value
        .parse::<u32>()
        .map(|secs| SignedDuration::from_secs(i64::from(secs)))
        .map_err(|_| format!("expected a whole number of seconds, got {value:?}"))
}

fn parse_positive_secs(value: &str) -> Result<SignedDuration, String> {
    match parse_secs(value)? {
        secs if secs.is_positive() => Ok(secs),
        _ => Err(format!("expected a positive integer, got {value:?}")),
    }
}

fn parse_interval(value: &str) -> Result<SignedDuration, String> {
    match parse_secs(value)? {
        secs if secs >= MIN_INTERVAL => Ok(secs),
        _ => Err(format!(
            "expected at least {} seconds, got {value:?}",
            MIN_INTERVAL.as_secs()
        )),
    }
}

fn parse_reserve(value: &str) -> Result<u32, String> {
    let budget = GovernorConfig::default().daily_budget;
    match value.parse::<u32>() {
        Ok(reserve) if reserve < budget => Ok(reserve),
        _ => Err(format!(
            "expected a whole number of credits below {budget}, got {value:?}"
        )),
    }
}

fn parse_timeout(value: &str) -> Result<Duration, String> {
    match value.parse::<u64>() {
        Ok(secs) if secs > 0 => Ok(Duration::from_secs(secs)),
        _ => Err(format!("expected a positive integer, got {value:?}")),
    }
}

fn parse_timeout_ms(value: &str) -> Result<Duration, String> {
    match value.parse::<u64>() {
        Ok(ms) if ms > 0 => Ok(Duration::from_millis(ms)),
        _ => Err(format!("expected a positive integer, got {value:?}")),
    }
}

fn parse_capacity(value: &str) -> Result<NonZeroUsize, String> {
    value
        .parse::<NonZeroUsize>()
        .map_err(|_| format!("expected a positive integer, got {value:?}"))
}

fn parse_request_limit(value: &str) -> Result<NonZeroU32, String> {
    value
        .parse::<NonZeroU32>()
        .map_err(|_| format!("expected a positive integer, got {value:?}"))
}

/// The key's value never appears in the error.
fn parse_api_key(value: &str) -> Result<ApiKey, String> {
    ApiKey::parse(value).map_err(|e| e.to_string())
}

fn parse_base_url(value: &str) -> Result<BaseUrl, String> {
    BaseUrl::parse(value).map_err(|e| format!("{e}, in {value:?}"))
}

fn parse_url(value: &str) -> Result<Url, String> {
    match Url::parse(value) {
        Ok(url) if matches!(url.scheme(), "http" | "https") => Ok(url),
        Ok(_) => Err(format!("expected an http or https URL, got {value:?}")),
        Err(e) => Err(format!("invalid URL {value:?}: {e}")),
    }
}

fn default_http_bind_addr() -> SocketAddr {
    DEFAULT_HTTP_BIND_ADDR
        .parse()
        .expect("the default bind address is valid")
}

fn parse_socket_addr(value: &str) -> Result<SocketAddr, String> {
    value.parse().map_err(|_| {
        format!("expected an IP address and port such as 127.0.0.1:8080, got {value:?}")
    })
}

fn parse_log_format(value: &str) -> Result<LogFormat, String> {
    match value {
        "text" => Ok(LogFormat::Text),
        "json" => Ok(LogFormat::Json),
        _ => Err(format!("expected \"text\" or \"json\", got {value:?}")),
    }
}

fn parse_filter(value: &str) -> Result<EnvFilter, String> {
    EnvFilter::try_new(value).map_err(|e| format!("invalid filter {value:?}: {e}"))
}

struct Reader<F> {
    lookup: F,
    problems: Vec<Problem>,
}

impl<F: Fn(&str) -> Result<String, VarError>> Reader<F> {
    fn problem(&mut self, variable: &'static str, reason: impl Into<String>) {
        self.problems.push(Problem {
            variable,
            reason: reason.into(),
        });
    }

    /// The variable's value; `None` if unset or empty. A value that is not
    /// UTF-8 is recorded as a problem and also yields `None`.
    fn read(&mut self, name: &'static str) -> Option<String> {
        match (self.lookup)(name) {
            Ok(value) if !value.is_empty() => Some(value),
            Ok(_) | Err(VarError::NotPresent) => None,
            Err(VarError::NotUnicode(_)) => {
                self.problem(name, "value is not valid UTF-8");
                None
            }
        }
    }

    fn required(&mut self, name: &'static str) -> Option<String> {
        let before = self.problems.len();
        let value = self.read(name);
        if value.is_none() && self.problems.len() == before {
            self.problem(name, "is required but not set");
        }
        value
    }

    fn optional(&mut self, name: &'static str) -> Option<String> {
        self.read(name)
    }

    /// `None` when absent or invalid (the latter is recorded as a problem).
    fn optional_parsed<T>(
        &mut self,
        name: &'static str,
        parse: impl FnOnce(&str) -> Result<T, String>,
    ) -> Option<T> {
        let value = self.read(name)?;
        self.parsed(name, &value, parse)
    }

    fn parsed<T>(
        &mut self,
        name: &'static str,
        value: &str,
        parse: impl FnOnce(&str) -> Result<T, String>,
    ) -> Option<T> {
        parse(value)
            .map_err(|reason| self.problem(name, reason))
            .ok()
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;
    use std::ffi::OsString;

    use secrecy::ExposeSecret;

    use super::*;

    const SECRET: &str = "s3cr3t-value";

    fn load(vars: &[(&str, &str)]) -> Result<Config, ConfigError> {
        let vars: HashMap<String, String> = vars
            .iter()
            .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
            .collect();
        Config::from_lookup(|name| vars.get(name).cloned().ok_or(VarError::NotPresent))
    }

    fn required() -> Vec<(&'static str, &'static str)> {
        vec![
            ("OPENSKY_CLIENT_ID", "my-client"),
            ("OPENSKY_CLIENT_SECRET", SECRET),
        ]
    }

    fn variables(error: &ConfigError) -> Vec<&'static str> {
        error.problems.iter().map(|p| p.variable).collect()
    }

    #[test]
    fn reads_every_variable() {
        let mut vars = required();
        vars.extend([
            ("OPENSKY_API_BASE_URL", "http://localhost:1/api/"),
            ("OPENSKY_TOKEN_URL", "http://localhost:1/token"),
            ("OPENSKY_TIMEOUT_SECS", "5"),
            ("ADSB_LOL_API_KEY", "adsb-key"),
            ("ADSB_LOL_API_BASE_URL", "http://localhost:2/history"),
            ("ADSB_LOL_TIMEOUT_SECS", "7"),
            ("ADSB_LOL_DAILY_REQUEST_LIMIT", "250"),
            ("ADSB_LOL_ROUTESET_TIMEOUT_MS", "1500"),
            ("ROUTESET_CACHE_TTL_SECS", "3600"),
            ("ROUTESET_CACHE_CAPACITY", "32"),
            ("TRACE_CACHE_CAPACITY", "16"),
            ("RATE_LIMIT_CLIENT", "10:20"),
            ("RATE_LIMIT_CLIENT_LOOKUPS", "1:2"),
            ("RATE_LIMIT_TOTAL", "100:200"),
            ("RATE_LIMIT_TOTAL_LOOKUPS", "30:40"),
            ("RATE_LIMIT_MAX_CLIENTS", "50"),
            ("HTTP_BIND_ADDR", "0.0.0.0:9000"),
            ("ENRICHMENT_DATA_DIR", "/srv/sky-karen/data"),
            ("LOG_FORMAT", "json"),
            ("RUST_LOG", "sky_karen=debug"),
        ]);
        let config = load(&vars).unwrap();

        assert_eq!(
            config.opensky.api_base_url.as_ref().map(Url::as_str),
            Some("http://localhost:1/api/")
        );
        assert_eq!(
            config.opensky.token_url.as_ref().map(Url::as_str),
            Some("http://localhost:1/token")
        );
        assert_eq!(config.opensky.timeout, Some(Duration::from_secs(5)));
        assert!(config.adsblol.api_key.is_some());
        // A trailing slash is added so that request paths are appended.
        assert_eq!(
            config.adsblol.api_base_url.as_ref().map(BaseUrl::to_string),
            Some("http://localhost:2/history/".to_owned())
        );
        assert_eq!(config.adsblol.timeout, Some(Duration::from_secs(7)));
        assert_eq!(config.adsblol.daily_request_limit, NonZeroU32::new(250));
        assert_eq!(
            config.adsblol.routeset_timeout,
            Some(Duration::from_millis(1500))
        );
        assert_eq!(config.routeset_cache.ttl, Duration::from_secs(3600));
        assert_eq!(config.routeset_cache.capacity.get(), 32);
        assert_eq!(config.trace_cache.capacity.get(), 16);
        assert_eq!(config.trace_cache.ttl, TraceCacheSettings::default().ttl);
        let rate = |per_minute, burst| Rate::new(per_minute, burst).unwrap();
        assert_eq!(
            config.rate_limits,
            RateLimits {
                client: rate(10, 20),
                client_lookups: rate(1, 2),
                total: rate(100, 200),
                total_lookups: rate(30, 40),
                max_clients: NonZeroUsize::new(50).unwrap(),
            }
        );
        assert_eq!(config.http_bind_addr.to_string(), "0.0.0.0:9000");
        assert_eq!(
            config.enrichment_data_dir,
            PathBuf::from("/srv/sky-karen/data")
        );
        assert_eq!(config.logging.format, LogFormat::Json);
        assert_eq!(config.logging.filter.to_string(), "sky_karen=debug");
    }

    #[test]
    fn optional_variables_default_when_absent() {
        let config = load(&required()).unwrap();

        assert_eq!(config.opensky.api_base_url, None);
        assert_eq!(config.opensky.token_url, None);
        assert_eq!(config.opensky.timeout, None);
        assert!(config.adsblol.api_key.is_none());
        assert!(config.adsblol.api_base_url.is_none());
        assert_eq!(config.adsblol.timeout, None);
        assert_eq!(config.adsblol.daily_request_limit, None);
        assert_eq!(config.adsblol.routeset_timeout, None);
        assert_eq!(config.routeset_cache, RoutesetCacheSettings::default());
        assert_eq!(config.trace_cache, TraceCacheSettings::default());
        assert_eq!(config.rate_limits, RateLimits::default());
        assert_eq!(config.http_bind_addr.to_string(), "127.0.0.1:8080");
        assert_eq!(config.enrichment_data_dir, PathBuf::from("data"));
        assert_eq!(config.logging.format, LogFormat::Text);
        assert_eq!(config.logging.filter.to_string(), DEFAULT_LOG_FILTER);
    }

    #[test]
    fn a_rate_limit_needs_a_positive_rate_and_burst() {
        for value in ["300", "0:5", "5:0", "-1:5", "5:5:5", "a:b", ":"] {
            let mut vars = required();
            vars.push(("RATE_LIMIT_CLIENT", value));
            let error = load(&vars).unwrap_err();
            assert_eq!(variables(&error), ["RATE_LIMIT_CLIENT"], "{value}");
        }
    }

    #[test]
    fn reports_every_problem_at_once() {
        let error = load(&[
            ("OPENSKY_TIMEOUT_SECS", "0"),
            ("LOG_FORMAT", "xml"),
            ("RUST_LOG", "sky_karen=loud"),
        ])
        .unwrap_err();

        assert_eq!(
            variables(&error),
            [
                "OPENSKY_CLIENT_ID",
                "OPENSKY_CLIENT_SECRET",
                "OPENSKY_TIMEOUT_SECS",
                "LOG_FORMAT",
                "RUST_LOG"
            ]
        );
        let message = error.to_string();
        for name in variables(&error) {
            assert!(message.contains(name), "{name} missing from: {message}");
        }
    }

    #[test]
    fn invalid_values_are_reported_even_with_credentials_present() {
        let mut vars = required();
        vars.extend([
            ("OPENSKY_API_BASE_URL", "not a url"),
            ("OPENSKY_TOKEN_URL", "ftp://example.com/token"),
            ("OPENSKY_TIMEOUT_SECS", "soon"),
            ("ADSB_LOL_API_BASE_URL", "api.adsb.lol"),
            ("ADSB_LOL_DAILY_REQUEST_LIMIT", "0"),
            ("ADSB_LOL_ROUTESET_TIMEOUT_MS", "0"),
            ("ROUTESET_CACHE_TTL_SECS", "-1"),
            ("ROUTESET_CACHE_CAPACITY", "0"),
            ("TRACE_CACHE_CAPACITY", "none"),
            ("HTTP_BIND_ADDR", "localhost"),
            ("LOG_FORMAT", "xml"),
        ]);
        let error = load(&vars).unwrap_err();

        assert_eq!(
            variables(&error),
            [
                "OPENSKY_API_BASE_URL",
                "OPENSKY_TOKEN_URL",
                "OPENSKY_TIMEOUT_SECS",
                "ADSB_LOL_API_BASE_URL",
                "ADSB_LOL_DAILY_REQUEST_LIMIT",
                "ADSB_LOL_ROUTESET_TIMEOUT_MS",
                "ROUTESET_CACHE_TTL_SECS",
                "ROUTESET_CACHE_CAPACITY",
                "TRACE_CACHE_CAPACITY",
                "HTTP_BIND_ADDR",
                "LOG_FORMAT"
            ]
        );
        assert!(!error.to_string().contains(SECRET));
    }

    #[test]
    fn reads_the_live_variables() {
        let mut vars = required();
        vars.extend([
            ("LIVE_OVERVIEW_INTERVAL_SECS", "60"),
            ("LIVE_FOCUS_INTERVAL_SECS", "15"),
            ("LIVE_CREDIT_RESERVE", "800"),
            ("LIVE_IDLE_TIMEOUT_SECS", "120"),
            ("LIVE_MAX_POSITION_AGE_SECS", "45"),
        ]);
        let live = load(&vars).unwrap().live;

        assert_eq!(
            live.governor.overview_interval,
            SignedDuration::from_secs(60)
        );
        assert_eq!(live.governor.focus_interval, SignedDuration::from_secs(15));
        assert_eq!(live.governor.reserve, 800);
        assert_eq!(live.governor.idle_timeout, SignedDuration::from_secs(120));
        assert_eq!(live.store.max_position_age, SignedDuration::from_secs(45));
    }

    #[test]
    fn live_settings_default_to_the_library_defaults() {
        assert_eq!(load(&required()).unwrap().live, LiveConfig::default());
    }

    #[test]
    fn invalid_live_variables_are_all_reported() {
        let mut vars = required();
        vars.extend([
            ("LIVE_OVERVIEW_INTERVAL_SECS", "4"),
            ("LIVE_FOCUS_INTERVAL_SECS", "ten"),
            ("LIVE_CREDIT_RESERVE", "4000"),
            ("LIVE_IDLE_TIMEOUT_SECS", "0"),
            ("LIVE_MAX_POSITION_AGE_SECS", "-1"),
        ]);
        let error = load(&vars).unwrap_err();

        assert_eq!(
            variables(&error),
            [
                "LIVE_OVERVIEW_INTERVAL_SECS",
                "LIVE_FOCUS_INTERVAL_SECS",
                "LIVE_CREDIT_RESERVE",
                "LIVE_IDLE_TIMEOUT_SECS",
                "LIVE_MAX_POSITION_AGE_SECS",
            ]
        );
    }

    #[test]
    fn empty_value_counts_as_missing() {
        let error =
            load(&[("OPENSKY_CLIENT_ID", ""), ("OPENSKY_CLIENT_SECRET", SECRET)]).unwrap_err();
        assert_eq!(variables(&error), ["OPENSKY_CLIENT_ID"]);

        let mut vars = required();
        vars.extend([("LOG_FORMAT", ""), ("OPENSKY_TIMEOUT_SECS", "")]);
        let config = load(&vars).unwrap();
        assert_eq!(config.logging.format, LogFormat::Text);
        assert_eq!(config.opensky.timeout, None);
    }

    #[test]
    fn non_utf8_value_is_invalid() {
        let error = Config::from_lookup(|name| match name {
            "OPENSKY_CLIENT_ID" => Err(VarError::NotUnicode(OsString::from("x"))),
            "OPENSKY_CLIENT_SECRET" => Ok(SECRET.to_owned()),
            _ => Err(VarError::NotPresent),
        })
        .unwrap_err();

        assert_eq!(error.problems.len(), 1);
        assert!(error.problems[0].reason.contains("UTF-8"));
    }

    #[test]
    fn debug_output_hides_the_secrets() {
        let mut vars = required();
        vars.push(("ADSB_LOL_API_KEY", "adsb-s3cr3t"));
        let shown = format!("{:?}", load(&vars).unwrap());
        assert!(!shown.contains(SECRET));
        assert!(!shown.contains("adsb-s3cr3t"));
    }

    #[test]
    fn empty_adsb_lol_key_means_keyless() {
        let mut vars = required();
        vars.push(("ADSB_LOL_API_KEY", ""));
        assert!(load(&vars).unwrap().adsblol.api_key.is_none());
    }

    #[test]
    fn an_adsb_lol_key_that_cannot_be_a_header_is_rejected_without_echoing_it() {
        let mut vars = required();
        vars.push(("ADSB_LOL_API_KEY", "adsb-s3cr3t\nX-Injected: 1"));
        let error = load(&vars).unwrap_err();

        assert_eq!(variables(&error), ["ADSB_LOL_API_KEY"]);
        assert!(!error.to_string().contains("adsb-s3cr3t"));
    }

    #[test]
    fn an_adsb_lol_url_that_is_not_http_is_rejected() {
        let mut vars = required();
        vars.push(("ADSB_LOL_API_BASE_URL", "ftp://api.adsb.lol/"));
        let error = load(&vars).unwrap_err();

        assert_eq!(variables(&error), ["ADSB_LOL_API_BASE_URL"]);
        assert!(error.problems[0].reason.contains("http or https"));
    }

    #[test]
    fn tracing_is_off_by_default_even_with_an_endpoint() {
        let mut vars = required();
        vars.push(("OTEL_EXPORTER_OTLP_ENDPOINT", "https://otlp.example/otlp"));
        assert!(load(&vars).unwrap().tracing.is_none());
        vars.push(("OTEL_TRACES_EXPORTER", "none"));
        assert!(load(&vars).unwrap().tracing.is_none());
    }

    #[test]
    fn otlp_tracing_needs_an_endpoint() {
        let mut vars = required();
        vars.push(("OTEL_TRACES_EXPORTER", "otlp"));
        let error = load(&vars).unwrap_err();
        assert_eq!(variables(&error), ["OTEL_EXPORTER_OTLP_ENDPOINT"]);
    }

    #[test]
    fn reads_the_tracing_variables() {
        let mut vars = required();
        vars.extend([
            ("OTEL_TRACES_EXPORTER", "otlp"),
            ("OTEL_EXPORTER_OTLP_ENDPOINT", "https://otlp.example/otlp/"),
            (
                "OTEL_EXPORTER_OTLP_HEADERS",
                "Authorization=Basic%20MTIzOmdsY18r/w==, X-Scope=a%2Cb",
            ),
            ("OTEL_TRACES_SAMPLER_ARG", "0.25"),
        ]);
        let tracing = load(&vars).unwrap().tracing.unwrap();
        assert_eq!(tracing.traces_url(), "https://otlp.example/otlp/v1/traces");
        assert_eq!(tracing.sample_ratio, 0.25);
        let headers: Vec<(&str, &str)> = tracing
            .headers
            .iter()
            .map(|(name, value)| (name.as_str(), value.expose_secret()))
            .collect();
        // `+` stays `+`: base64 tokens contain it.
        assert_eq!(
            headers,
            [
                ("Authorization", "Basic MTIzOmdsY18r/w=="),
                ("X-Scope", "a,b")
            ]
        );
        assert!(!format!("{tracing:?}").contains("MTIz"));
    }

    #[test]
    fn bad_tracing_values_are_reported_without_the_secret() {
        let mut vars = required();
        vars.extend([
            ("OTEL_TRACES_EXPORTER", "jaeger"),
            ("OTEL_EXPORTER_OTLP_HEADERS", "Authorization=Basic%2"),
            ("OTEL_TRACES_SAMPLER_ARG", "2"),
        ]);
        let error = load(&vars).unwrap_err();
        assert_eq!(
            variables(&error),
            [
                "OTEL_TRACES_EXPORTER",
                "OTEL_EXPORTER_OTLP_HEADERS",
                "OTEL_TRACES_SAMPLER_ARG"
            ]
        );
        assert!(!error.to_string().contains("Basic"));
    }
}
