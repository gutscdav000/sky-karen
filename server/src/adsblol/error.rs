//! Errors returned by the ADSB.lol client.

use std::error::Error as StdError;
use std::time::Duration;

use jiff::Timestamp;

/// Anything that can go wrong talking to ADSB.lol.
///
/// The client reports failures and leaves policy (backoff, pacing) to callers.
/// Underlying HTTP and JSON library errors are available through
/// [`std::error::Error::source`] but are not part of this type's interface.
#[derive(Debug, thiserror::Error)]
#[non_exhaustive]
pub enum Error {
    /// ADSB.lol rejected the API key. A wrong key is worse than none: fix or
    /// remove it. Retrying won't help.
    #[error("ADSB.lol rejected the API key")]
    InvalidApiKey,

    /// ADSB.lol refused the request because a quota window is used up.
    #[error("ADSB.lol quota exceeded")]
    RateLimited {
        /// How long ADSB.lol says to wait, if it said.
        retry_after: Option<Duration>,
    },

    /// The client's own daily request budget is spent; nothing was sent.
    #[error("ADSB.lol daily request budget of {limit} is spent until {resets_at}")]
    BudgetExhausted {
        /// The configured daily limit.
        limit: u32,
        /// When the current 24-hour quota window ends.
        resets_at: Timestamp,
    },

    /// Any other non-success response.
    #[error("ADSB.lol responded {status}: {message}")]
    Provider {
        /// HTTP status.
        status: u16,
        /// Response body text, shortened.
        message: String,
    },

    /// The HTTP client could not be created, or a request path did not
    /// resolve against the base URL. Settings are checked when they are made
    /// ([`super::ApiKey::parse`], [`crate::net::BaseUrl::parse`]), so this
    /// does not report bad input.
    #[error("invalid ADSB.lol client configuration: {0}")]
    Configuration(String),

    /// The request did not complete: connection failure, timeout, TLS error.
    #[error("request to ADSB.lol failed")]
    Transport(#[source] Box<dyn StdError + Send + Sync>),

    /// The response did not have the expected shape.
    #[error("unexpected response from ADSB.lol")]
    Decode(#[source] Box<dyn StdError + Send + Sync>),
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
