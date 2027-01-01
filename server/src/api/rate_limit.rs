//! Request limits of `/api/v1`: per client, and for all clients together.
//!
//! A request over a limit gets `429 rate_limited` with `Retry-After` before
//! any handler runs: it registers no viewer, renders nothing and calls no
//! provider. The limits protect this server's CPU and bandwidth, and keep one
//! client from spending the shared ADSB.lol budget. They are not the credit
//! governor, which paces the OpenSky polls and never depends on how many
//! requests arrive, nor a cap on viewers.
//!
//! # Buckets
//!
//! Every limit is a token bucket: a request takes a token, and tokens come
//! back at a steady rate, up to the bucket's size (the burst).
//!
//! | Requests | Client | Client, lookups | Total | Total, lookups |
//! |---|---|---|---|---|
//! | `/live`, unknown paths | x | | x | |
//! | `/aircraft/{icao24}`, `…/trace` (lookups) | x | x | x | x |
//! | `/status` | x | | | |
//!
//! Lookups can each cost one ADSB.lol request, `/live` never does. `/status`
//! stays outside the totals, so a flood does not hide the server's state
//! from its operator. A request takes its tokens from all its buckets or,
//! when one is empty, from none: a client over its own limit does not use up
//! the total.
//!
//! # Clients
//!
//! A client is an address as [`client_ip`] finds it, an IPv6 one cut to its
//! `/64` network, which one customer usually owns whole. `X-Viewer-Id` does
//! not count: the client picks it, so a new one per request would undo the
//! limit. People behind one address share its limits, so these leave room
//! for several pages.
//!
//! A client whose buckets are full again is the same as one never seen, so
//! it is dropped: nothing outlives its refill time (one minute at most with
//! the defaults) by more than [`SWEEP_EVERY`]. Above
//! [`RateLimits::max_clients`], the client closest to full buckets makes
//! room, which forgets the least. A refused request adds no client.
//!
//! The state is in this process, like the rest of the server's: production
//! runs one. With more instances, each would allow these limits by itself.

use std::collections::HashMap;
use std::net::{IpAddr, Ipv6Addr, SocketAddr};
use std::num::{NonZeroU32, NonZeroUsize};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use axum::extract::{ConnectInfo, MatchedPath, Request, State};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};

use super::client_ip::client_ip;
use super::{AIRCRAFT_PATH, ApiError, STATUS_PATH, TRACE_PATH};

/// How often full buckets are dropped while requests arrive.
const SWEEP_EVERY: Duration = Duration::from_mins(1);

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

    /// The time one token takes to come back.
    fn interval(self) -> Duration {
        Duration::from_mins(1) / self.per_minute.get()
    }

    /// The time an empty bucket takes to fill.
    fn fill_time(self) -> Duration {
        self.interval() * self.burst.get()
    }
}

/// Every limit. The README says what normal use needs and how the defaults
/// follow from it.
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

/// A token bucket, stored as the one moment that describes it: when it is
/// full again. Each token taken moves that moment one interval later.
#[derive(Debug, Clone, Copy)]
struct Bucket {
    full_at: Instant,
}

impl Bucket {
    fn full(now: Instant) -> Self {
        Self { full_at: now }
    }

    /// How long until the bucket has a token; zero if it has one.
    fn wait(self, rate: Rate, now: Instant) -> Duration {
        let after = self.full_at.max(now) + rate.interval();
        after.saturating_duration_since(now + rate.fill_time())
    }

    fn take(&mut self, rate: Rate, now: Instant) {
        self.full_at = self.full_at.max(now) + rate.interval();
    }
}

/// A pair of buckets: for every request, and for lookups only.
#[derive(Debug, Clone, Copy)]
struct Buckets {
    requests: Bucket,
    lookups: Bucket,
}

impl Buckets {
    fn full(now: Instant) -> Self {
        Self {
            requests: Bucket::full(now),
            lookups: Bucket::full(now),
        }
    }

    /// When both buckets are full again.
    fn full_at(&self) -> Instant {
        self.requests.full_at.max(self.lookups.full_at)
    }

    fn wait(&self, kind: Kind, requests: Rate, lookups: Rate, now: Instant) -> Duration {
        let wait = self.requests.wait(requests, now);
        match kind {
            Kind::Lookup => wait.max(self.lookups.wait(lookups, now)),
            Kind::Live | Kind::Status => wait,
        }
    }

    fn take(&mut self, kind: Kind, requests: Rate, lookups: Rate, now: Instant) {
        self.requests.take(requests, now);
        if kind == Kind::Lookup {
            self.lookups.take(lookups, now);
        }
    }
}

/// Which buckets a request takes a token from.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Kind {
    /// `/live`, and every path not named below.
    Live,
    /// Details or history of one aircraft.
    Lookup,
    /// `/status`.
    Status,
}

impl Kind {
    fn of(route: Option<&MatchedPath>) -> Self {
        match route.map(MatchedPath::as_str) {
            Some(AIRCRAFT_PATH | TRACE_PATH) => Self::Lookup,
            Some(STATUS_PATH) => Self::Status,
            _ => Self::Live,
        }
    }
}

/// Whose limit a refused request hit.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Limit {
    Client,
    Total,
}

/// A refused request: which limit, and how long until it has room.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Throttled {
    limit: Limit,
    wait: Duration,
}

impl From<Throttled> for ApiError {
    fn from(throttled: Throttled) -> Self {
        let message = match throttled.limit {
            Limit::Client => "too many requests from this network",
            Limit::Total => "the server gets too many requests right now",
        };
        // Rounded up, so a client that waits exactly this long gets a token.
        let secs = throttled.wait.as_nanos().div_ceil(1_000_000_000);
        let secs = u32::try_from(secs).unwrap_or(u32::MAX);
        Self::RateLimited {
            message: message.into(),
            retry_after_s: NonZeroU32::new(secs).unwrap_or(NonZeroU32::MIN),
        }
    }
}

/// What `/status` shows of the limiter. Counts since the server started; no
/// address.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(super) struct RateLimitStats {
    /// Requests within every limit.
    pub(super) allowed: u64,
    /// Requests refused because their client was over its limit.
    pub(super) throttled_client: u64,
    /// Requests refused because all clients together were over the total.
    pub(super) throttled_total: u64,
    /// Clients tracked now.
    pub(super) clients: usize,
    /// Most clients tracked at once.
    pub(super) clients_limit: usize,
    /// Clients dropped before their buckets were full, to make room.
    pub(super) evicted: u64,
}

/// `None` is every request without an address.
type Client = Option<IpAddr>;

#[derive(Debug)]
struct Counted {
    total: Buckets,
    /// At most [`RateLimits::max_clients`].
    clients: HashMap<Client, Buckets>,
    next_sweep: Instant,
    allowed: u64,
    throttled_client: u64,
    throttled_total: u64,
    evicted: u64,
}

/// Counts requests against [`RateLimits`]. One lock guards the counts, so
/// requests at the same moment cannot share a token.
#[derive(Debug)]
pub struct RateLimiter {
    limits: RateLimits,
    counted: Mutex<Counted>,
}

impl RateLimiter {
    /// A limiter that has seen no request.
    #[must_use]
    pub fn new(limits: RateLimits) -> Self {
        let now = Instant::now();
        Self {
            limits,
            counted: Mutex::new(Counted {
                total: Buckets::full(now),
                clients: HashMap::new(),
                next_sweep: now + SWEEP_EVERY,
                allowed: 0,
                throttled_client: 0,
                throttled_total: 0,
                evicted: 0,
            }),
        }
    }

    /// Takes a request's tokens, or none and says why not.
    fn admit(&self, client: Client, kind: Kind, now: Instant) -> Result<(), Throttled> {
        let limits = &self.limits;
        let client = client.map(network);
        let mut counted = self.lock();
        let counted = &mut *counted;
        if now >= counted.next_sweep {
            counted.sweep(now);
        }

        let seen = counted.clients.get(&client).copied();
        let mut own = seen.unwrap_or_else(|| Buckets::full(now));
        let own_wait = own.wait(kind, limits.client, limits.client_lookups, now);
        let total_wait = if kind == Kind::Status {
            Duration::ZERO
        } else {
            counted
                .total
                .wait(kind, limits.total, limits.total_lookups, now)
        };
        let wait = own_wait.max(total_wait);
        if !own_wait.is_zero() {
            counted.throttled_client += 1;
            return Err(Throttled {
                limit: Limit::Client,
                wait,
            });
        }
        if !total_wait.is_zero() {
            counted.throttled_total += 1;
            return Err(Throttled {
                limit: Limit::Total,
                wait,
            });
        }

        own.take(kind, limits.client, limits.client_lookups, now);
        if kind != Kind::Status {
            counted
                .total
                .take(kind, limits.total, limits.total_lookups, now);
        }
        if seen.is_none() {
            counted.make_room(limits.max_clients, now);
        }
        counted.clients.insert(client, own);
        counted.allowed += 1;
        Ok(())
    }

    /// The counts so far, and the clients tracked at `now`.
    pub(super) fn stats(&self, now: Instant) -> RateLimitStats {
        let mut counted = self.lock();
        counted.sweep(now);
        RateLimitStats {
            allowed: counted.allowed,
            throttled_client: counted.throttled_client,
            throttled_total: counted.throttled_total,
            clients: counted.clients.len(),
            clients_limit: self.limits.max_clients.get(),
            evicted: counted.evicted,
        }
    }

    fn lock(&self) -> MutexGuard<'_, Counted> {
        self.counted.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

impl Counted {
    /// Drops the clients whose buckets are full: they look unseen anyway.
    fn sweep(&mut self, now: Instant) {
        self.clients.retain(|_, buckets| buckets.full_at() > now);
        self.next_sweep = now + SWEEP_EVERY;
    }

    /// Leaves room for one more client.
    fn make_room(&mut self, max_clients: NonZeroUsize, now: Instant) {
        if self.clients.len() < max_clients.get() {
            return;
        }
        self.sweep(now);
        if self.clients.len() < max_clients.get() {
            return;
        }
        let fullest = self
            .clients
            .iter()
            .min_by_key(|(_, buckets)| buckets.full_at())
            .map(|(client, _)| *client);
        if let Some(fullest) = fullest {
            self.clients.remove(&fullest);
            self.evicted += 1;
        }
    }
}

/// The address a limit counts for: an IPv6 one without its last 64 bits.
fn network(ip: IpAddr) -> IpAddr {
    match ip {
        IpAddr::V4(_) => ip,
        IpAddr::V6(v6) => Ipv6Addr::from_bits(v6.to_bits() & !u128::from(u64::MAX)).into(),
    }
}

/// Middleware: answers 429 for a request over a limit, before its handler.
pub(super) async fn enforce(
    State(limiter): State<Arc<RateLimiter>>,
    request: Request,
    next: Next,
) -> Response {
    let peer = request.extensions().get::<ConnectInfo<SocketAddr>>();
    let client = client_ip(request.headers(), peer);
    let kind = Kind::of(request.extensions().get());
    match limiter.admit(client, kind, Instant::now()) {
        Ok(()) => next.run(request).await,
        Err(throttled) => ApiError::from(throttled).into_response(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SEC: Duration = Duration::from_secs(1);

    fn rate(per_minute: u32, burst: u32) -> Rate {
        Rate::new(per_minute, burst).unwrap()
    }

    /// 1 request a second, 3 at once, for one client; totals out of reach.
    fn limits() -> RateLimits {
        RateLimits {
            client: rate(60, 3),
            client_lookups: rate(6, 2),
            total: rate(60_000, 60_000),
            total_lookups: rate(60_000, 60_000),
            ..RateLimits::default()
        }
    }

    fn address(n: u32) -> IpAddr {
        IpAddr::from(n.to_be_bytes())
    }

    /// How many of `n` requests of `kind` at `now` pass.
    fn passed(limiter: &RateLimiter, client: IpAddr, kind: Kind, now: Instant, n: u32) -> usize {
        (0..n)
            .filter(|_| limiter.admit(Some(client), kind, now).is_ok())
            .count()
    }

    #[test]
    fn a_burst_passes_then_tokens_come_back_one_by_one_up_to_the_burst() {
        let limiter = RateLimiter::new(limits());
        let t0 = Instant::now();
        let at = |secs: u32, n| passed(&limiter, address(1), Kind::Live, t0 + SEC * secs, n);
        assert_eq!(at(0, 10), 3);
        assert_eq!(at(1, 10), 1);
        assert_eq!(at(3, 10), 2);
        // An hour does not save up more than the burst.
        assert_eq!(at(3600, 10), 3);
    }

    #[test]
    fn waiting_exactly_the_told_time_is_enough_and_less_is_not() {
        let limiter = RateLimiter::new(limits());
        let t0 = Instant::now();
        passed(&limiter, address(1), Kind::Live, t0, 3);
        let now = t0 + Duration::from_millis(300);
        let refused = limiter
            .admit(Some(address(1)), Kind::Live, now)
            .unwrap_err();
        assert_eq!(refused.wait, Duration::from_millis(700));
        let early = now + refused.wait.saturating_sub(Duration::from_nanos(1));
        assert!(limiter.admit(Some(address(1)), Kind::Live, early).is_err());
        assert!(
            limiter
                .admit(Some(address(1)), Kind::Live, now + refused.wait)
                .is_ok()
        );
    }

    #[test]
    fn retry_after_is_rounded_up_to_whole_seconds() {
        let told = |millis| match ApiError::from(Throttled {
            limit: Limit::Client,
            wait: Duration::from_millis(millis),
        }) {
            ApiError::RateLimited { retry_after_s, .. } => retry_after_s.get(),
            other => panic!("{other}"),
        };
        assert_eq!([told(1), told(1000), told(1001)], [1, 1, 2]);
    }

    #[test]
    fn refused_requests_do_not_push_the_next_token_back() {
        let limiter = RateLimiter::new(limits());
        let t0 = Instant::now();
        // Ten requests a second for a minute: the burst, then the rate.
        let total: usize = (0..600)
            .map(|n| {
                let now = t0 + Duration::from_millis(100) * n;
                passed(&limiter, address(1), Kind::Live, now, 1)
            })
            .sum();
        assert_eq!(total, 3 + 59);
    }

    #[test]
    fn lookups_have_a_smaller_limit_inside_the_client_s() {
        let limiter = RateLimiter::new(limits());
        let now = Instant::now();
        assert_eq!(passed(&limiter, address(1), Kind::Lookup, now, 10), 2);
        // Refused lookups took nothing from the limit polling uses.
        assert_eq!(passed(&limiter, address(1), Kind::Live, now, 10), 1);
        assert_eq!(passed(&limiter, address(2), Kind::Lookup, now, 10), 2);
    }

    #[test]
    fn a_client_over_its_limit_does_not_use_up_the_total() {
        let limiter = RateLimiter::new(RateLimits {
            total: rate(1, 10),
            ..limits()
        });
        let now = Instant::now();
        assert_eq!(passed(&limiter, address(1), Kind::Live, now, 1000), 3);
        assert_eq!(passed(&limiter, address(2), Kind::Live, now, 1000), 3);
        assert_eq!(passed(&limiter, address(3), Kind::Live, now, 1000), 3);
        assert_eq!(passed(&limiter, address(4), Kind::Live, now, 1000), 1);
        let refused = limiter
            .admit(Some(address(5)), Kind::Live, now)
            .unwrap_err();
        assert_eq!(refused.limit, Limit::Total);
        // Nor did the total's refusal cost client 5 a token or an entry.
        assert!(!limiter.lock().clients.contains_key(&Some(address(5))));
    }

    #[test]
    fn status_is_limited_per_client_but_not_by_the_total() {
        let limiter = RateLimiter::new(RateLimits {
            total: rate(1, 1),
            ..limits()
        });
        let now = Instant::now();
        assert_eq!(passed(&limiter, address(1), Kind::Live, now, 2), 1);
        assert_eq!(passed(&limiter, address(2), Kind::Status, now, 10), 3);
    }

    #[test]
    fn concurrent_requests_never_share_a_token() {
        let limiter = RateLimiter::new(RateLimits {
            client: rate(1, 100),
            ..limits()
        });
        let now = Instant::now();
        let total: usize = std::thread::scope(|scope| {
            let threads: Vec<_> = (0..8)
                .map(|_| scope.spawn(|| passed(&limiter, address(1), Kind::Live, now, 100)))
                .collect();
            threads.into_iter().map(|t| t.join().unwrap()).sum()
        });
        assert_eq!(total, 100);
        let stats = limiter.stats(now);
        assert_eq!((stats.allowed, stats.throttled_client), (100, 700));
    }

    #[test]
    fn a_client_is_dropped_once_its_buckets_are_full_again() {
        let limiter = RateLimiter::new(limits());
        let t0 = Instant::now();
        passed(&limiter, address(1), Kind::Live, t0, 3); // full after 3 s
        passed(&limiter, address(2), Kind::Lookup, t0, 2); // full after 20 s
        assert_eq!(limiter.stats(t0).clients, 2);
        assert_eq!(limiter.stats(t0 + SEC * 3).clients, 1);
        assert_eq!(limiter.stats(t0 + SEC * 20).clients, 0);
        // Requests sweep too, without anyone reading the stats.
        passed(&limiter, address(3), Kind::Live, t0 + SEC * 21, 1);
        passed(&limiter, address(4), Kind::Live, t0 + SEC * 90, 1);
        assert_eq!(limiter.lock().clients.len(), 1);
    }

    #[test]
    fn the_table_stays_within_its_cap_and_keeps_those_over_their_limit() {
        let limiter = RateLimiter::new(RateLimits {
            client: rate(60, 60),
            max_clients: NonZeroUsize::new(10).unwrap(),
            ..limits()
        });
        let now = Instant::now();
        assert_eq!(passed(&limiter, address(0), Kind::Live, now, 100), 60);
        for n in 1..1000 {
            assert!(limiter.admit(Some(address(n)), Kind::Live, now).is_ok());
            assert!(limiter.lock().clients.len() <= 10);
        }
        // A flood of addresses does not reset a client that is at its limit.
        assert!(limiter.admit(Some(address(0)), Kind::Live, now).is_err());
        let stats = limiter.stats(now);
        assert_eq!((stats.clients, stats.clients_limit), (10, 10));
        assert_eq!(stats.evicted, 990);
    }

    /// Replays `times` (seconds, kind) of one address against the defaults.
    fn refused_by_defaults(mut times: Vec<(f64, Kind)>) -> usize {
        times.sort_by(|a, b| a.0.total_cmp(&b.0));
        let limiter = RateLimiter::new(RateLimits::default());
        let t0 = Instant::now();
        times
            .into_iter()
            .filter(|&(at, kind)| {
                let now = t0 + Duration::from_secs_f64(at);
                limiter.admit(Some(address(1)), kind, now).is_err()
            })
            .count()
    }

    /// Ten minutes of one page's polls every `every` seconds, after the
    /// catch-up polls of a server that wakes: 2, 4, 8 and 16 s apart.
    fn polls(every: u32) -> Vec<(f64, Kind)> {
        let catch_up = [0, 2, 6, 14];
        let steady = (30..600).step_by(every as usize);
        catch_up
            .into_iter()
            .chain(steady)
            .map(|at| (f64::from(at), Kind::Live))
            .collect()
    }

    /// Selecting an aircraft every `every` seconds for ten minutes: a poll
    /// for the new selection, its details and its history.
    fn selections(every: u32) -> Vec<(f64, Kind)> {
        (0..600)
            .step_by(every as usize)
            .flat_map(|at| {
                let at = f64::from(at);
                [
                    (at + 0.4, Kind::Live),
                    (at, Kind::Lookup),
                    (at + 0.2, Kind::Lookup),
                ]
            })
            .collect()
    }

    /// The numbers the README derives the defaults from.
    #[test]
    fn normal_use_stays_within_the_default_limits() {
        // One person, without a break: a camera move that loads a new area
        // every second, and another aircraft every two seconds.
        let moves = (0..600).map(|at| (f64::from(at), Kind::Live));
        let mut busy = polls(30);
        busy.extend(moves);
        busy.extend(selections(2));
        assert_eq!(refused_by_defaults(busy), 0);

        // Five people behind one address, each with another aircraft every
        // ten seconds.
        let household = (0..5)
            .flat_map(|_| polls(30).into_iter().chain(selections(10)))
            .collect();
        assert_eq!(refused_by_defaults(household), 0);

        // An office behind one address: 40 pages that wake together, and 100
        // that poll at their own times.
        let waking = (0..40).flat_map(|_| polls(30)).collect();
        assert_eq!(refused_by_defaults(waking), 0);
        let steady = (0..100)
            .flat_map(|page| (0..20).map(move |n| f64::from(n * 30) + 0.3 * f64::from(page)))
            .map(|at| (at, Kind::Live))
            .collect();
        assert_eq!(refused_by_defaults(steady), 0);

        // The shortest poll interval the configuration allows, in 20 tabs.
        let tabs = (0..20).flat_map(|_| polls(5)).collect();
        assert_eq!(refused_by_defaults(tabs), 0);
    }

    #[test]
    fn abuse_is_held_to_the_default_rate() {
        // 50 history requests a second for a minute.
        let flood = (0..3000).map(|n| (f64::from(n) / 50.0, Kind::Lookup));
        let refused = refused_by_defaults(flood.collect());
        // The burst of 60 and then one a second.
        assert!((119..=120).contains(&(3000 - refused)), "{refused}");
    }

    #[test]
    fn one_client_cannot_use_up_the_default_totals() {
        let limits = RateLimits::default();
        for (client, total) in [
            (limits.client, limits.total),
            (limits.client_lookups, limits.total_lookups),
        ] {
            assert!(client.per_minute.get() * 10 <= total.per_minute.get());
            assert!(client.burst.get() * 5 <= total.burst.get());
        }
    }
}
