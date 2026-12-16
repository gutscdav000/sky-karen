//! The client's own count of requests against ADSB.lol's daily quota.
//!
//! ADSB.lol sends no "remaining" header, so the client counts. The quota is a
//! fixed 24-hour window aligned to the Unix epoch (not a local or UTC midnight
//! reset), so each window starts at a multiple of 86,400 seconds.

use jiff::{SignedDuration, Timestamp};

const WINDOW_SECONDS: i64 = 86_400;

/// Requests spent in the current window.
#[derive(Debug)]
pub(super) struct Budget {
    limit: u32,
    window: i64,
    spent: u32,
}

impl Budget {
    pub(super) const fn new(limit: u32) -> Self {
        Self {
            limit,
            window: i64::MIN,
            spent: 0,
        }
    }

    pub(super) const fn limit(&self) -> u32 {
        self.limit
    }

    /// Records one request at `now`, or returns when the window ends if the
    /// budget is spent.
    pub(super) fn try_spend(&mut self, now: Timestamp) -> Result<(), Timestamp> {
        self.roll(now);
        if self.spent >= self.limit {
            return Err(window_end(self.window));
        }
        self.spent += 1;
        Ok(())
    }

    /// Requests still allowed in the window containing `now`.
    pub(super) fn remaining(&mut self, now: Timestamp) -> u32 {
        self.roll(now);
        self.limit - self.spent
    }

    fn roll(&mut self, now: Timestamp) {
        let window = now.as_second().div_euclid(WINDOW_SECONDS);
        if window != self.window {
            self.window = window;
            self.spent = 0;
        }
    }
}

fn window_end(window: i64) -> Timestamp {
    Timestamp::UNIX_EPOCH + SignedDuration::from_secs((window + 1) * WINDOW_SECONDS)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(seconds: i64) -> Timestamp {
        Timestamp::from_second(seconds).unwrap()
    }

    #[test]
    fn spends_up_to_the_limit_then_reports_the_window_end() {
        let mut budget = Budget::new(2);
        let now = at(1_797_432_608); // 2026-12-16T14:50:08Z
        assert_eq!(budget.remaining(now), 2);
        assert_eq!(budget.try_spend(now), Ok(()));
        assert_eq!(budget.try_spend(now), Ok(()));
        assert_eq!(budget.remaining(now), 0);
        // Windows are epoch-aligned, which here coincides with UTC midnight.
        assert_eq!(budget.try_spend(now), Err(at(1_797_465_600)));
    }

    #[test]
    fn a_new_window_starts_exactly_at_a_multiple_of_one_day() {
        let mut budget = Budget::new(1);
        let last_second = at(WINDOW_SECONDS * 20_000 - 1);
        let next_window = at(WINDOW_SECONDS * 20_000);
        assert_eq!(budget.try_spend(last_second), Ok(()));
        assert!(budget.try_spend(last_second).is_err());
        assert_eq!(budget.try_spend(next_window), Ok(()));
    }

    #[test]
    fn a_zero_limit_refuses_everything() {
        let mut budget = Budget::new(0);
        assert!(budget.try_spend(at(0)).is_err());
    }
}
