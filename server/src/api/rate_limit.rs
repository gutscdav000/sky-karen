//! Request limits of `/api/v1`: per client address, and for all together.

use std::num::{NonZeroU32, NonZeroUsize};

/// A token bucket's size and refill rate.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Rate {
    /// Tokens that come back each minute: the sustained rate.
    pub per_minute: NonZeroU32,
    /// Tokens in a full bucket: the requests that may come at once.
    pub burst: NonZeroU32,
}

impl Rate {
    /// `per_minute` sustained and `burst` at once; `None` if either is 0.
    #[must_use]
    pub fn new(per_minute: u32, burst: u32) -> Option<Self> {
        Some(Self {
            per_minute: NonZeroU32::new(per_minute)?,
            burst: NonZeroU32::new(burst)?,
        })
    }
}

/// Every limit.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RateLimits {
    /// All requests of one client.
    pub client: Rate,
    /// The details and history requests of one client.
    pub client_lookups: Rate,
    /// All requests of all clients together, `/status` excepted.
    pub total: Rate,
    /// The details and history requests of all clients together.
    pub total_lookups: Rate,
    /// Most clients tracked at once.
    pub max_clients: NonZeroUsize,
}

impl Default for RateLimits {
    fn default() -> Self {
        let rate = |per_minute, burst| Rate::new(per_minute, burst).expect("non-zero constants");
        Self {
            client: rate(300, 120),
            client_lookups: rate(60, 60),
            total: rate(3000, 600),
            total_lookups: rate(600, 300),
            max_clients: NonZeroUsize::new(4096).expect("non-zero constant"),
        }
    }
}

/// Counts requests against [`RateLimits`].
#[derive(Debug)]
pub struct RateLimiter;

impl RateLimiter {
    /// A limiter that has seen no request.
    #[must_use]
    pub fn new(_limits: RateLimits) -> Self {
        Self
    }
}
