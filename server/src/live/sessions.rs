//! The session registry: who is being served, and what they look at.
//!
//! A session is one active browser page, named by an opaque id. It holds one
//! of a limited number of slots from its admission until it is released, or
//! until it is not seen for a whole lease. The registry is pure: the caller
//! passes the time and the lease, and keeps it behind one lock, which makes
//! each call here atomic.
//!
//! The lease follows the poll interval, which pages are told, so it changes
//! over time. A longer lease extends every active session. A shorter one never
//! brings the end of a session forward: a page told to come back in 120 s
//! keeps its slot until then.
//!
//! Every count is derived from the map or only ever goes up, so a repeated
//! release cannot free a second slot. A rejected session is not stored: the
//! registry never holds more than `limit` ids.

use std::collections::HashMap;
use std::num::NonZeroUsize;

use jiff::{SignedDuration, Timestamp};
use thiserror::Error;

use super::governor::Viewer;
use crate::domain::{BoundingBox, Position};

/// The default of [`LiveConfig::max_sessions`](super::LiveConfig).
pub const DEFAULT_MAX_SESSIONS: NonZeroUsize = NonZeroUsize::new(100).unwrap();

/// Every slot is taken, and the session holds none of them.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Error)]
#[error("every session slot is taken")]
pub struct AtCapacity;

/// The active sessions, and what happened to sessions since the start.
/// Counts only: no ids.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct SessionStats {
    /// The most sessions active at once.
    pub limit: usize,
    /// Sessions active now: `admitted - released - expired`.
    pub active: usize,
    /// Sessions given a slot. One that comes back counts again.
    pub admitted: u64,
    /// Sessions that gave their slot back.
    pub released: u64,
    /// Sessions whose lease ended without a release.
    pub expired: u64,
    /// Requests turned away. A page that retries counts each time.
    pub rejected: u64,
}

/// What a session looks at: its view and its selected aircraft's position.
pub(super) type Demand = (BoundingBox, Option<Position>);

struct Session {
    last_seen: Timestamp,
    /// How long after `last_seen` the slot is free. The end never moves
    /// earlier.
    lease: SignedDuration,
    /// `None` until the session asks for live positions.
    demand: Option<Demand>,
}

/// The sessions that hold a slot.
pub(super) struct Sessions {
    limit: NonZeroUsize,
    active: HashMap<String, Session>,
    admitted: u64,
    released: u64,
    expired: u64,
    rejected: u64,
}

impl Sessions {
    pub(super) fn new(limit: NonZeroUsize) -> Self {
        Self {
            limit,
            active: HashMap::new(),
            admitted: 0,
            released: 0,
            expired: 0,
            rejected: 0,
        }
    }

    /// Renews the lease of session `id`, or gives it a free slot. `demand`
    /// replaces what the session looks at; `None` keeps it. Returns whether
    /// the governor must decide again: the demand changed, or the session was
    /// not seen for `lease`, so the governor stopped counting it.
    pub(super) fn admit(
        &mut self,
        id: String,
        demand: Option<Demand>,
        now: Timestamp,
        lease: SignedDuration,
    ) -> Result<bool, AtCapacity> {
        self.expire(now, lease);
        if !self.active.contains_key(&id) {
            if self.active.len() >= self.limit.get() {
                self.rejected += 1;
                return Err(AtCapacity);
            }
            self.admitted += 1;
        }
        let session = self.active.entry(id).or_insert(Session {
            last_seen: now,
            lease,
            demand: None,
        });
        let unseen = now.duration_since(session.last_seen);
        let lapsed = unseen >= lease;
        session.last_seen = now;
        // A details request must not end the lease before the poll it is for.
        session.lease = lease.max(session.lease - unseen);
        let changed = demand.is_some() && session.demand != demand;
        if changed {
            session.demand = demand;
        }
        Ok(changed || lapsed)
    }

    /// Frees the slot of session `id`. Does nothing if it holds none.
    pub(super) fn release(&mut self, id: &str) {
        if self.active.remove(id).is_some() {
            self.released += 1;
        }
    }

    /// Frees the slots of the sessions not seen for their lease, which is at
    /// least `lease` from now on.
    pub(super) fn expire(&mut self, now: Timestamp, lease: SignedDuration) {
        let before = self.active.len();
        self.active.retain(|_, session| {
            session.lease = session.lease.max(lease);
            now.duration_since(session.last_seen) < session.lease
        });
        self.expired += (before - self.active.len()) as u64;
    }

    /// The sessions that look at live positions, for the governor.
    pub(super) fn viewers(&self) -> Vec<Viewer> {
        self.active
            .values()
            .filter_map(|session| {
                let (view, selected) = session.demand?;
                Some(Viewer {
                    view,
                    selected,
                    last_seen: session.last_seen,
                })
            })
            .collect()
    }

    pub(super) fn stats(&self) -> SessionStats {
        SessionStats {
            limit: self.limit.get(),
            active: self.active.len(),
            admitted: self.admitted,
            released: self.released,
            expired: self.expired,
            rejected: self.rejected,
        }
    }
}

#[cfg(test)]
mod tests {
    use proptest::prelude::*;

    use super::*;

    const LEASE: SignedDuration = SignedDuration::from_secs(90);

    #[derive(Debug, Clone)]
    enum Step {
        Admit(u8),
        Release(u8),
        Wait(i64),
    }

    fn step() -> impl Strategy<Value = Step> {
        prop_oneof![
            4 => (0..12u8).prop_map(Step::Admit),
            2 => (0..12u8).prop_map(Step::Release),
            1 => (0..120i64).prop_map(Step::Wait),
        ]
    }

    proptest! {
        /// Whatever order admissions, repeated releases and pauses come in:
        /// never over the limit, never a rejection of an admitted session or
        /// while a slot is free, and the counts always add up.
        #[test]
        fn the_counts_hold_for_any_sequence(steps in prop::collection::vec(step(), 0..200)) {
            let limit = 5;
            let mut sessions = Sessions::new(NonZeroUsize::new(limit).unwrap());
            let mut now = Timestamp::UNIX_EPOCH;
            for step in steps {
                match step {
                    Step::Admit(id) => {
                        sessions.expire(now, LEASE);
                        let held = sessions.active.contains_key(&id.to_string());
                        let free = sessions.active.len() < limit;
                        let result = sessions.admit(id.to_string(), None, now, LEASE);
                        prop_assert_eq!(result.is_ok(), held || free);
                    }
                    Step::Release(id) => sessions.release(&id.to_string()),
                    Step::Wait(secs) => now += SignedDuration::from_secs(secs),
                }
                let stats = sessions.stats();
                prop_assert!(stats.active <= limit);
                prop_assert_eq!(
                    stats.admitted,
                    stats.active as u64 + stats.released + stats.expired
                );
            }
        }
    }

    #[test]
    fn a_shorter_lease_does_not_shorten_one_already_granted() {
        let mut sessions = Sessions::new(NonZeroUsize::new(1).unwrap());
        let start = Timestamp::UNIX_EPOCH;
        let at = |secs| start + SignedDuration::from_secs(secs);
        let slow = SignedDuration::from_secs(150);
        sessions.admit("a".into(), None, start, slow).unwrap();
        let rival = sessions.admit("b".into(), None, at(149), LEASE);
        assert_eq!(rival, Err(AtCapacity));

        // The renewal grants the lease of its own time.
        sessions.admit("a".into(), None, at(149), LEASE).unwrap();
        sessions.expire(at(149 + 89), LEASE);
        assert_eq!(sessions.stats().active, 1);
        sessions.expire(at(149 + 90), LEASE);
        assert_eq!(sessions.stats().expired, 1);
    }

    #[test]
    fn a_renewal_does_not_bring_the_end_forward() {
        // Told to poll in 120 s; the tier rises; a details request at 5 s.
        let mut sessions = Sessions::new(DEFAULT_MAX_SESSIONS);
        let start = Timestamp::UNIX_EPOCH;
        let at = |secs| start + SignedDuration::from_secs(secs);
        let slow = SignedDuration::from_secs(150);
        sessions.admit("a".into(), None, start, slow).unwrap();
        sessions.admit("a".into(), None, at(5), LEASE).unwrap();
        sessions.expire(at(149), LEASE);
        assert_eq!(sessions.stats().active, 1);
        sessions.expire(at(150), LEASE);
        assert_eq!(sessions.stats().active, 0);
    }

    #[test]
    fn a_longer_lease_extends_the_active_ones_for_good() {
        // A page can be told a longer poll interval after its admission.
        let mut sessions = Sessions::new(DEFAULT_MAX_SESSIONS);
        let start = Timestamp::UNIX_EPOCH;
        let at = |secs| start + SignedDuration::from_secs(secs);
        sessions.admit("a".into(), None, start, LEASE).unwrap();
        sessions.expire(at(1), SignedDuration::from_secs(150));
        sessions.expire(at(149), LEASE);
        assert_eq!(sessions.stats().active, 1);
        sessions.expire(at(150), LEASE);
        assert_eq!(sessions.stats().active, 0);
    }

    #[test]
    fn a_session_without_live_requests_is_no_demand() {
        let mut sessions = Sessions::new(DEFAULT_MAX_SESSIONS);
        let now = Timestamp::UNIX_EPOCH;
        let view = BoundingBox::new(40.0, 0.0, 50.0, 10.0).unwrap();
        assert_eq!(sessions.admit("a".into(), None, now, LEASE), Ok(false));
        assert_eq!(sessions.viewers(), []);

        let demand = Some((view, None));
        assert_eq!(sessions.admit("a".into(), demand, now, LEASE), Ok(true));
        assert_eq!(sessions.admit("a".into(), demand, now, LEASE), Ok(false));
        // A details request renews the lease and keeps the view.
        assert_eq!(sessions.admit("a".into(), None, now, LEASE), Ok(false));
        assert_eq!(sessions.viewers().len(), 1);
        assert_eq!(sessions.viewers()[0].view, view);
        assert_eq!(sessions.stats().admitted, 1);
    }
}
