//! Route refinement for `/aircraft`: asks ADSB.lol's free routeset endpoint
//! for the selected aircraft's route, and caches the answer per callsign.
//!
//! This is only for the one aircraft a user selected. Never call it from
//! `/live`, from [`live_meta`](super::live_meta), or for bulk enrichment:
//! those use the local route database only. The endpoint is free, but it is
//! a shared community service, and one request per live aircraft per poll
//! would be thousands of requests a minute.

use std::collections::HashMap;
use std::future::Future;
use std::num::NonZeroUsize;
use std::pin::Pin;
use std::sync::{Mutex, PoisonError};
use std::time::{Duration, Instant};

use crate::adsblol::{self, FlightRoute, RouteQuery};
use crate::domain::{Callsign, Position};

/// How `/aircraft` caches ADSB.lol routeset answers.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RoutesetCacheSettings {
    /// How long an answer is reused, including "no route". Default 6 hours:
    /// a callsign keeps its route for the whole flight.
    pub ttl: Duration,
    /// How many callsigns the cache holds; the least recently used goes
    /// first. Default 256.
    pub capacity: NonZeroUsize,
}

impl Default for RoutesetCacheSettings {
    fn default() -> Self {
        Self {
            ttl: Duration::from_hours(6),
            capacity: NonZeroUsize::new(256).expect("256 is not zero"),
        }
    }
}

/// Where `/aircraft` gets a flight's route. [`adsblol::Client`] is the real
/// source; another adapter can wrap it, for example to trace each request.
pub trait RouteSource: Send + Sync + 'static {
    /// The routes of `planes`, each checked against its position by the
    /// provider. Planes without a known route are left out.
    fn routeset<'a>(
        &'a self,
        planes: &'a [RouteQuery],
    ) -> Pin<Box<dyn Future<Output = Result<Vec<FlightRoute>, adsblol::Error>> + Send + 'a>>;
}

impl RouteSource for adsblol::Client {
    fn routeset<'a>(
        &'a self,
        planes: &'a [RouteQuery],
    ) -> Pin<Box<dyn Future<Output = Result<Vec<FlightRoute>, adsblol::Error>> + Send + 'a>> {
        Box::pin(adsblol::Client::routeset(self, planes))
    }
}

/// Asks ADSB.lol for routes, through a cache.
pub(super) struct RoutesetLookup {
    client: Box<dyn RouteSource>,
    cache: Mutex<RouteCache>,
}

impl RoutesetLookup {
    pub(super) fn new(client: impl RouteSource, settings: RoutesetCacheSettings) -> Self {
        Self {
            client: Box::new(client),
            cache: Mutex::new(RouteCache::new(settings)),
        }
    }

    /// ADSB.lol's route for `callsign`, flying at `position`, or `None` if it
    /// has none or the request failed. A failure is logged and not cached,
    /// so the caller falls back to the local route database.
    ///
    /// The answer is not checked against `position` here: the caller runs
    /// the plausibility check, because a cached answer may be hours old.
    pub(super) async fn route(
        &self,
        callsign: &Callsign,
        position: Position,
    ) -> Option<FlightRoute> {
        if let Cached::Hit(route) = self.cache().get(callsign.as_str(), Instant::now()) {
            return route;
        }
        let query = RouteQuery {
            callsign: callsign.clone(),
            position,
        };
        match self.client.routeset(std::slice::from_ref(&query)).await {
            Ok(routes) => {
                let route = routes.into_iter().find(|r| r.callsign == *callsign);
                self.cache()
                    .insert(callsign.as_str(), route.clone(), Instant::now());
                route
            }
            Err(error) => {
                tracing::warn!(
                    %callsign,
                    error = &error as &dyn std::error::Error,
                    "ADSB.lol routeset failed; using the local route database",
                );
                None
            }
        }
    }

    fn cache(&self) -> std::sync::MutexGuard<'_, RouteCache> {
        self.cache.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

/// A small LRU cache with a time to live. Callers pass the time, so tests
/// need no clock.
struct RouteCache {
    settings: RoutesetCacheSettings,
    entries: HashMap<Box<str>, Entry>,
    /// Increases on every use; the entry with the lowest `last_used` is the
    /// least recently used.
    uses: u64,
}

/// What the cache holds for one callsign.
#[derive(Debug, PartialEq)]
enum Cached {
    /// A fresh answer: the route, or `None` for "ADSB.lol has no route".
    Hit(Option<FlightRoute>),
    /// Nothing, or only an answer older than the TTL: ask ADSB.lol.
    Miss,
}

struct Entry {
    route: Option<FlightRoute>,
    stored_at: Instant,
    last_used: u64,
}

impl RouteCache {
    fn new(settings: RoutesetCacheSettings) -> Self {
        Self {
            settings,
            entries: HashMap::new(),
            uses: 0,
        }
    }

    /// The stored answer for `callsign`. An answer older than the TTL is
    /// removed and counts as a miss.
    fn get(&mut self, callsign: &str, now: Instant) -> Cached {
        let ttl = self.settings.ttl;
        let Some(entry) = self.entries.get_mut(callsign) else {
            return Cached::Miss;
        };
        if now.saturating_duration_since(entry.stored_at) >= ttl {
            self.entries.remove(callsign);
            return Cached::Miss;
        }
        self.uses += 1;
        entry.last_used = self.uses;
        Cached::Hit(entry.route.clone())
    }

    /// Stores the answer for `callsign`. When the cache is full, the least
    /// recently used entry makes room. A scan is fine at this size.
    fn insert(&mut self, callsign: &str, route: Option<FlightRoute>, now: Instant) {
        if !self.entries.contains_key(callsign)
            && self.entries.len() >= self.settings.capacity.get()
        {
            let oldest = self
                .entries
                .iter()
                .min_by_key(|(_, e)| e.last_used)
                .map(|(k, _)| k.clone());
            if let Some(oldest) = oldest {
                self.entries.remove(&oldest);
            }
        }
        self.uses += 1;
        self.entries.insert(
            callsign.into(),
            Entry {
                route,
                stored_at: now,
                last_used: self.uses,
            },
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::adsblol::RouteAirport;
    use crate::domain::{Latitude, Longitude};

    fn settings(ttl_secs: u64, capacity: usize) -> RoutesetCacheSettings {
        RoutesetCacheSettings {
            ttl: Duration::from_secs(ttl_secs),
            capacity: NonZeroUsize::new(capacity).unwrap(),
        }
    }

    fn route(callsign: &str) -> FlightRoute {
        let airport = |code: &str| RouteAirport {
            code: code.into(),
            iata: None,
            name: None,
            position: Position {
                latitude: Latitude::from_degrees(0.0).unwrap(),
                longitude: Longitude::from_degrees(0.0).unwrap(),
            },
        };
        FlightRoute {
            callsign: Callsign::new(callsign).unwrap(),
            airports: vec![airport("EDDF"), airport("KJFK")],
        }
    }

    #[test]
    fn an_answer_is_reused_until_the_ttl_ends() {
        let mut cache = RouteCache::new(settings(60, 4));
        let start = Instant::now();
        assert_eq!(cache.get("DLH400", start), Cached::Miss);
        cache.insert("DLH400", Some(route("DLH400")), start);
        let hit = cache.get("DLH400", start + Duration::from_secs(59));
        assert_eq!(hit, Cached::Hit(Some(route("DLH400"))));
        assert_eq!(
            cache.get("DLH400", start + Duration::from_secs(60)),
            Cached::Miss
        );
        // The expired entry is gone, not only hidden.
        assert!(cache.entries.is_empty());
    }

    #[test]
    fn no_route_is_cached_too() {
        let mut cache = RouteCache::new(settings(60, 4));
        let now = Instant::now();
        cache.insert("NOPE1", None, now);
        assert_eq!(cache.get("NOPE1", now), Cached::Hit(None));
    }

    #[test]
    fn a_full_cache_drops_the_least_recently_used() {
        let mut cache = RouteCache::new(settings(600, 2));
        let now = Instant::now();
        cache.insert("A1", Some(route("A1")), now);
        cache.insert("B2", Some(route("B2")), now);
        // Using A1 makes B2 the least recently used.
        assert_ne!(cache.get("A1", now), Cached::Miss);
        cache.insert("C3", Some(route("C3")), now);
        assert_ne!(cache.get("A1", now), Cached::Miss);
        assert_eq!(cache.get("B2", now), Cached::Miss);
        assert_ne!(cache.get("C3", now), Cached::Miss);
        assert_eq!(cache.entries.len(), 2);
    }

    #[test]
    fn replacing_an_entry_does_not_evict_another() {
        let mut cache = RouteCache::new(settings(600, 2));
        let now = Instant::now();
        cache.insert("A1", None, now);
        cache.insert("B2", None, now);
        cache.insert("A1", Some(route("A1")), now);
        assert_eq!(cache.entries.len(), 2);
        assert_eq!(cache.get("A1", now), Cached::Hit(Some(route("A1"))));
        assert_eq!(cache.get("B2", now), Cached::Hit(None));
    }

    #[test]
    fn the_defaults_are_six_hours_and_256_entries() {
        let defaults = RoutesetCacheSettings::default();
        assert_eq!(defaults.ttl, Duration::from_secs(21_600));
        assert_eq!(defaults.capacity.get(), 256);
    }
}
