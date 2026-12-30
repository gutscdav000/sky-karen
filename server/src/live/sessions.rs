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
//! A released id is over for good: a page that comes back uses a new one. The
//! registry remembers the id for [`REMEMBER_RELEASED`], so a request sent
//! before the release that arrives after it cannot take the slot again.
//!
//! Every count is derived from the map or only ever goes up, so a repeated
//! release cannot free a second slot. A rejected session is not stored: the
//! registry never holds more than `limit` active and [`MAX_RELEASED`]
//! released ids.

use std::collections::{HashMap, HashSet, VecDeque};
use std::num::NonZeroUsize;
use std::sync::Arc;

use jiff::{SignedDuration, Timestamp};
use thiserror::Error;

use super::governor::Viewer;
use crate::domain::{BoundingBox, Position};

/// The default of [`LiveConfig::max_sessions`](super::LiveConfig).
pub const DEFAULT_MAX_SESSIONS: NonZeroUsize = NonZeroUsize::new(100).unwrap();

/// How long a released id is remembered: far longer than a request can be on
/// its way.
const REMEMBER_RELEASED: SignedDuration = SignedDuration::from_mins(10);

/// The most released ids remembered, about 2 MB. Beyond it (16 releases a
/// second for 10 minutes) the oldest is forgotten early. Made-up releases can
/// cause that, but made-up ids can take the slots themselves anyway.
const MAX_RELEASED: usize = 10_000;

/// Why a session gets no slot.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Error)]
pub enum NotAdmitted {
    /// Every slot is taken, and the session holds none of them.
    #[error("every session slot is taken")]
    AtCapacity,
    /// The session was released. Only a new id can be admitted.
    #[error("the session was released")]
    Released,
}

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
    /// Sessions that gave their slot back before their lease ended.
    pub released: u64,
    /// Sessions whose lease ended without a release.
    pub expired: u64,
    /// Requests turned away because every slot was taken. A page that
    /// retries counts each time.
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

/// The ids released in the last [`REMEMBER_RELEASED`], at most
/// [`MAX_RELEASED`].
#[derive(Default)]
struct ReleasedIds {
    ids: HashSet<Arc<str>>,
    /// The same ids, oldest release first.
    order: VecDeque<(Timestamp, Arc<str>)>,
}

impl ReleasedIds {
    fn contains(&self, id: &str) -> bool {
        self.ids.contains(id)
    }

    fn insert(&mut self, id: &str, now: Timestamp) {
        let id: Arc<str> = id.into();
        if self.ids.insert(id.clone()) {
            self.order.push_back((now, id));
        }
        if self.order.len() > MAX_RELEASED {
            self.forget_oldest();
        }
    }

    fn forget_old(&mut self, now: Timestamp) {
        while let Some((at, _)) = self.order.front()
            && now.duration_since(*at) >= REMEMBER_RELEASED
        {
            self.forget_oldest();
        }
    }

    fn forget_oldest(&mut self) {
        if let Some((_, id)) = self.order.pop_front() {
            self.ids.remove(&id);
        }
    }
}

/// The sessions that hold a slot, and the ids that no longer may.
pub(super) struct Sessions {
    limit: NonZeroUsize,
    active: HashMap<String, Session>,
    released_ids: ReleasedIds,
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
            released_ids: ReleasedIds::default(),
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
    ) -> Result<bool, NotAdmitted> {
        self.expire(now, lease);
        if self.released_ids.contains(&id) {
            return Err(NotAdmitted::Released);
        }
        if !self.active.contains_key(&id) {
            if self.active.len() >= self.limit.get() {
                self.rejected += 1;
                return Err(NotAdmitted::AtCapacity);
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

    /// Ends session `id` for good and frees its slot, if it holds one. An id
    /// never seen is remembered too: its first request can still be on its way.
    /// A session whose lease has ended counts as expired, not as released.
    pub(super) fn release(&mut self, id: &str, now: Timestamp, lease: SignedDuration) {
        self.expire(now, lease);
        self.released_ids.insert(id, now);
        if self.active.remove(id).is_some() {
            self.released += 1;
        }
    }

    /// Frees the slots of the sessions not seen for their lease, which is at
    /// least `lease` from now on. Forgets the ids released long ago.
    pub(super) fn expire(&mut self, now: Timestamp, lease: SignedDuration) {
        self.released_ids.forget_old(now);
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
        /// never over the limit, never a slot for a released session, never a
        /// rejection of an admitted one or while a slot is free, and the
        /// counts always add up.
        #[test]
        fn the_counts_hold_for_any_sequence(steps in prop::collection::vec(step(), 0..200)) {
            let limit = 5;
            let mut sessions = Sessions::new(NonZeroUsize::new(limit).unwrap());
            let mut now = Timestamp::UNIX_EPOCH;
            let mut released: HashMap<u8, Timestamp> = HashMap::new();
            for step in steps {
                match step {
                    Step::Admit(id) => {
                        sessions.expire(now, LEASE);
                        let held = sessions.active.contains_key(&id.to_string());
                        let free = sessions.active.len() < limit;
                        let result = sessions.admit(id.to_string(), None, now, LEASE);
                        let expected = if released.contains_key(&id) {
                            Err(NotAdmitted::Released)
                        } else if held || free {
                            Ok(())
                        } else {
                            Err(NotAdmitted::AtCapacity)
                        };
                        prop_assert_eq!(result.map(|_| ()), expected);
                    }
                    Step::Release(id) => {
                        sessions.release(&id.to_string(), now, LEASE);
                        released.entry(id).or_insert(now);
                    }
                    Step::Wait(secs) => {
                        now += SignedDuration::from_secs(secs);
                        released.retain(|_, at| now.duration_since(*at).as_secs() < 600);
                    }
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
    fn released_ids_are_forgotten_after_ten_minutes() {
        let mut sessions = Sessions::new(DEFAULT_MAX_SESSIONS);
        let start = Timestamp::UNIX_EPOCH;
        let at = |secs| start + SignedDuration::from_secs(secs);
        sessions.release("a", start, LEASE);
        sessions.release("a", at(300), LEASE);
        let late = sessions.admit("a".into(), None, at(599), LEASE);
        assert_eq!(late, Err(NotAdmitted::Released));
        sessions.expire(at(600), LEASE);
        assert!(sessions.released_ids.ids.is_empty());
        assert!(sessions.released_ids.order.is_empty());
    }

    #[test]
    fn a_flood_of_releases_stays_bounded_and_keeps_the_newest() {
        let mut sessions = Sessions::new(DEFAULT_MAX_SESSIONS);
        let now = Timestamp::UNIX_EPOCH;
        for i in 0..=MAX_RELEASED {
            sessions.release(&i.to_string(), now, LEASE);
        }
        assert_eq!(sessions.released_ids.ids.len(), MAX_RELEASED);
        assert_eq!(sessions.released_ids.order.len(), MAX_RELEASED);
        for id in ["1".to_owned(), MAX_RELEASED.to_string()] {
            let late = sessions.admit(id, None, now, LEASE);
            assert_eq!(late, Err(NotAdmitted::Released));
        }
        assert!(sessions.admit("0".into(), None, now, LEASE).is_ok());
    }

    #[test]
    fn a_shorter_lease_does_not_shorten_one_already_granted() {
        let mut sessions = Sessions::new(NonZeroUsize::new(1).unwrap());
        let start = Timestamp::UNIX_EPOCH;
        let at = |secs| start + SignedDuration::from_secs(secs);
        let slow = SignedDuration::from_secs(150);
        sessions.admit("a".into(), None, start, slow).unwrap();
        let rival = sessions.admit("b".into(), None, at(149), LEASE);
        assert_eq!(rival, Err(NotAdmitted::AtCapacity));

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
