//! Errors returned by the OpenSky client.

use std::error::Error as StdError;
use std::time::Duration;

use jiff::Timestamp;

use super::credits::Bucket;

/// Anything that can go wrong talking to OpenSky.
///
/// The client reports failures and leaves policy (backoff, pacing) to callers.
/// Underlying HTTP and JSON library errors are available through
/// [`std::error::Error::source`] but are not part of this type's interface.
#[derive(Debug, thiserror::Error)]
#[non_exhaustive]
pub enum Error {
    /// The token endpoint rejected the client ID or secret. Retrying won't help.
    #[error("OpenSky rejected the client credentials ({status}): {message}")]
    CredentialsRejected {
        /// HTTP status from the token endpoint.
        status: u16,
        /// OpenSky's explanation, if any.
        message: String,
    },

    /// A freshly issued token was still refused.
    #[error("OpenSky refused a freshly issued access token")]
    Unauthorized,

    /// The bucket's credits are used up.
    #[error("OpenSky {bucket} credits are exhausted")]
    RateLimited {
        /// The exhausted budget.
        bucket: Bucket,
        /// How long OpenSky says to wait, if it said.
        retry_after: Option<Duration>,
    },

    /// The requested moment is outside the last hour.
    #[error("{requested} is outside the hour of history OpenSky serves")]
    TimeOutOfRange {
        /// The moment that was asked for.
        requested: Timestamp,
    },

    /// Any other non-success response.
    #[error("OpenSky responded {status}: {message}")]
    Provider {
        /// HTTP status.
        status: u16,
        /// Response body text, shortened.
        message: String,
    },

    /// The client could not be configured, for example because of an invalid URL.
    #[error("invalid OpenSky client configuration: {0}")]
    Configuration(String),

    /// The request did not complete: connection failure, timeout, TLS error.
    #[error("request to OpenSky failed")]
    Transport(#[source] Box<dyn StdError + Send + Sync>),

    /// The response did not have the expected shape.
    #[error("unexpected response from OpenSky")]
    Decode(#[source] Box<dyn StdError + Send + Sync>),
}

impl Error {
    /// Whether the request provably never reached OpenSky's API, so that
    /// OpenSky cannot have charged credits for it.
    ///
    /// True when no connection was made (refused, DNS failure, TLS handshake
    /// failure, connect timeout), when the token endpoint rejected the
    /// credentials, and when the URL could not be built. Every other error
    /// is false, including a timeout after the request went out and any
    /// answer from OpenSky: there, OpenSky may have done the work.
    #[must_use]
    pub fn not_sent(&self) -> bool {
        match self {
            Self::Configuration(_) | Self::CredentialsRejected { .. } => true,
            Self::Transport(source) => source
                .downcast_ref::<reqwest::Error>()
                .is_some_and(reqwest::Error::is_connect),
            _ => false,
        }
    }
}

/// Shortens a response body for inclusion in an error message.
pub(super) fn truncate(text: &str) -> String {
    const LIMIT: usize = 200;
    let text = text.trim();
    match text.char_indices().nth(LIMIT) {
        Some((cut, _)) => format!("{}…", &text[..cut]),
        None => text.to_owned(),
    }
}
