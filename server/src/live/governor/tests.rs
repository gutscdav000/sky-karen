use super::*;
use proptest::prelude::*;

/// A [`Jitter`] that always returns the same value.
struct FixedJitter(SignedDuration);

impl Jitter for FixedJitter {
    fn sample(&mut self, max: SignedDuration) -> SignedDuration {
        self.0.min(max)
    }
}

fn t0() -> Timestamp {
    "2026-12-16T12:00:00Z".parse().unwrap()
}

fn secs(n: i64) -> SignedDuration {
    SignedDuration::from_secs(n)
}

fn governor() -> Governor<FixedJitter> {
    governor_with(GovernorConfig::default())
}

fn governor_with(config: GovernorConfig) -> Governor<FixedJitter> {
    Governor::new(config, FixedJitter(secs(3))).unwrap()
}

fn world_view() -> BoundingBox {
    BoundingBox::new(-60.0, -120.0, 70.0, 120.0).unwrap()
}

fn position(lat: f64, lon: f64) -> Position {
    Position {
        latitude: Latitude::from_degrees(lat).unwrap(),
        longitude: Longitude::from_degrees(lon).unwrap(),
    }
}

fn viewer(last_seen: Timestamp) -> Viewer {
    Viewer {
        view: world_view(),
        selected: None,
        last_seen,
    }
}

fn selecting(last_seen: Timestamp, lat: f64, lon: f64) -> Viewer {
    Viewer {
        selected: Some(position(lat, lon)),
        ..viewer(last_seen)
    }
}

fn ok(remaining: Option<u32>) -> Outcome {
    Outcome::Ok { remaining }
}

fn poll(action: LaneAction) -> Poll {
    match action {
        LaneAction::Poll(poll) => poll,
        other => panic!("expected a poll, got {other:?}"),
    }
}

fn region(poll: &Poll) -> BoundingBox {
    match poll.query.area {
        Area::Region(bbox) => bbox,
        Area::Global => panic!("expected a region"),
    }
}

/// Sends every poll in `decision` at `now`; OpenSky reports `remaining`.
fn send_all(
    gov: &mut Governor<FixedJitter>,
    now: Timestamp,
    decision: &Decision,
    remaining: Option<u32>,
) {
    for p in decision.polls().collect::<Vec<_>>() {
        gov.record_poll(now, &p, ok(remaining));
    }
}

/// Puts the header balance at `remaining`, through a focus poll long ago, so
/// that the overview lane has no data and no schedule.
fn with_header(remaining: u32) -> Governor<FixedJitter> {
    let mut gov = governor();
    let earlier = t0() - SignedDuration::from_hours(2);
    let probe = Poll {
        lane: Lane::Focus,
        query: StatesQuery::latest(Area::Region(BoundingBox::new(0.0, 0.0, 1.0, 1.0).unwrap())),
        kind: PollKind::Scheduled,
    };
    gov.record_poll(earlier, &probe, ok(Some(remaining)));
    gov
}

// ---- Config --------------------------------------------------------------

#[test]
fn defaults_match_the_ticket() {
    let config = GovernorConfig::default();
    assert_eq!(config.overview_interval, secs(30));
    assert_eq!(config.focus_interval, secs(10));
    assert_eq!(config.reserve, 400);
    assert_eq!(config.idle_timeout, secs(90));
    assert_eq!(config.daily_budget, 4_000);
    assert_eq!(config.tiers, TierConfig::default());
    assert_eq!(config.tiers.reduced_at_percent, 50);
    assert_eq!(config.tiers.low_below_percent, 15);
    assert_eq!(config.tiers.reduced_factor, 2);
    assert_eq!(config.tiers.low_overview_factor, 4);
    assert_eq!(config.max_jitter, secs(10));
    assert_eq!(config.probe_interval, SignedDuration::from_hours(1));
    assert_eq!(config.follow_interval, SignedDuration::from_mins(5));
    assert!(config.validate().is_ok());
}

#[test]
fn validate_rejects_bad_settings() {
    let bad: Vec<fn(&mut GovernorConfig)> = vec![
        |c| c.overview_interval = secs(4),
        |c| c.focus_interval = secs(4),
        |c| c.reserve = 4_000,
        |c| c.daily_budget = 0,
        |c| c.idle_timeout = SignedDuration::ZERO,
        |c| c.focus_span_degrees = 5.01,
        |c| c.focus_span_degrees = 0.0,
        |c| c.focus_span_degrees = f64::NAN,
        |c| c.max_jitter = secs(-1),
        |c| c.default_retry_after = secs(-1),
        |c| c.probe_interval = secs(1),
        |c| c.follow_interval = secs(29),
        |c| c.cold_start_cooldown = secs(-1),
        |c| c.tiers.low_below_percent = 60,
        |c| c.tiers.reduced_at_percent = 101,
        |c| c.tiers.reduced_factor = 0,
        |c| c.tiers.low_overview_factor = 1,
    ];
    for (i, change) in bad.into_iter().enumerate() {
        let mut config = GovernorConfig::default();
        change(&mut config);
        assert!(config.validate().is_err(), "change {i} was accepted");
        assert!(Governor::new(config, SeededJitter::new(1)).is_err());
    }
}

// ---- Cold start and idle ---------------------------------------------------

#[test]
fn no_viewers_means_no_polls() {
    let mut gov = governor();
    let d = gov.decide(t0(), &[]);
    assert_eq!(d.overview, LaneAction::Off);
    assert_eq!(d.focus, LaneAction::Off);
    assert_eq!(d.status, Status::Ok);
    assert_eq!(d.wake_at(), None);
}

#[test]
fn first_viewer_gets_one_immediate_global_poll() {
    let mut gov = governor();
    let d = gov.decide(t0(), &[viewer(t0())]);
    let p = poll(d.overview);
    assert_eq!(p.query, StatesQuery::latest(Area::Global));
    assert_eq!(p.kind, PollKind::ColdStart);
    assert_eq!(p.cost(), 4);
    // A large view and no selection: no focus.
    assert_eq!(d.focus, LaneAction::Off);

    gov.record_poll(t0(), &p, ok(Some(3_996)));
    let d = gov.decide(t0() + secs(1), &[viewer(t0() + secs(1))]);
    assert_eq!(d.overview, LaneAction::WaitUntil(t0() + secs(30)));
}

#[test]
fn cold_start_may_use_the_reserve() {
    // 402 credits: exhausted (below reserve + 4), but enough for one global poll.
    let mut gov = with_header(402);
    let d = gov.decide(t0(), &[viewer(t0())]);
    assert_eq!(d.tier, Tier::Exhausted);
    assert_eq!(poll(d.overview).kind, PollKind::ColdStart);
}

#[test]
fn cold_start_needs_the_credits_it_costs() {
    let mut gov = with_header(3);
    let d = gov.decide(t0(), &[viewer(t0())]);
    assert_eq!(d.overview, LaneAction::Off);
}

#[test]
fn cold_start_runs_at_most_once_per_cooldown() {
    let mut gov = with_header(402); // exhausted for scheduled polls
    let d = gov.decide(t0(), &[viewer(t0())]);
    gov.record_poll(t0(), &poll(d.overview), ok(Some(398)));

    // The viewer leaves, the data gets old, and the viewer returns.
    let back = t0() + SignedDuration::from_mins(10);
    assert_eq!(gov.decide(back - secs(1), &[]).overview, LaneAction::Off);
    let d = gov.decide(back, &[viewer(back)]);
    assert_eq!(
        d.overview,
        LaneAction::Off,
        "second cold start inside the cooldown"
    );

    let later = t0() + SignedDuration::from_mins(70);
    gov.decide(later - secs(1), &[]);
    assert_eq!(
        poll(gov.decide(later, &[viewer(later)]).overview).kind,
        PollKind::ColdStart
    );
}

#[test]
fn returning_viewer_with_fresh_data_gets_no_cold_start() {
    let mut gov = with_header(500);
    let d = gov.decide(t0(), &[viewer(t0())]);
    gov.record_poll(t0(), &poll(d.overview), ok(Some(496)));
    gov.decide(t0() + secs(10), &[]);
    let mut config = gov.config().clone();
    config.cold_start_cooldown = SignedDuration::ZERO;
    gov.config = config;
    let d = gov.decide(t0() + secs(20), &[viewer(t0() + secs(20))]);
    // Low tier: the regular 120 s schedule, no second cold start.
    assert_eq!(d.overview, LaneAction::WaitUntil(t0() + secs(120)));
}

#[test]
fn viewers_idle_for_the_timeout_stop_both_lanes() {
    let mut gov = governor();
    let seen = t0();
    let v = selecting(seen, 50.0, 8.0);
    let d = gov.decide(seen, &[v]);
    send_all(&mut gov, seen, &d, Some(3_995));

    let d = gov.decide(seen + secs(89), &[v]);
    assert!(matches!(d.overview, LaneAction::Poll(_)));
    assert!(matches!(d.focus, LaneAction::Poll(_)));

    let d = gov.decide(seen + secs(90), &[v]);
    assert_eq!(d.overview, LaneAction::Off);
    assert_eq!(d.focus, LaneAction::Off);
    assert_eq!(d.wake_at(), None);
}

#[test]
fn a_viewer_polling_every_next_poll_s_in_the_low_tier_stays_active() {
    let mut gov = with_header(500);
    let seen = t0();
    let d = gov.decide(seen, &[viewer(seen)]);
    assert_eq!(d.tier, Tier::Low);
    assert_eq!(d.next_poll_s(), 120);
    send_all(&mut gov, seen, &d, Some(496));

    // The client waits `next_poll_s` between requests, so the server last
    // saw it almost 120 s ago: longer than the configured idle timeout.
    assert!(secs(119) > gov.config().idle_timeout);
    let d = gov.decide(seen + secs(119), &[viewer(seen)]);
    assert_eq!(d.overview, LaneAction::WaitUntil(seen + secs(120)));

    // Its next request is a little late; the overview poll is due and runs.
    let d = gov.decide(seen + secs(125), &[viewer(seen)]);
    assert_eq!(poll(d.overview).kind, PollKind::Scheduled);
}

#[test]
fn the_idle_timeout_is_never_shorter_than_one_and_a_quarter_poll_intervals() {
    let at = t0();
    // Full (30 s) and reduced (60 s): the configured 90 s.
    assert_eq!(with_header(3_000).idle_timeout(at), secs(90));
    assert_eq!(with_header(1_500).idle_timeout(at), secs(90));
    // Low and exhausted (120 s): the interval plus a quarter of it.
    assert_eq!(with_header(500).idle_timeout(at), secs(150));
    assert_eq!(with_header(100).idle_timeout(at), secs(150));

    // The end-to-end run: 5 s polls and a 6 s timeout.
    let config = GovernorConfig {
        overview_interval: secs(5),
        idle_timeout: secs(6),
        ..GovernorConfig::default()
    };
    assert_eq!(
        governor_with(config).idle_timeout(at),
        SignedDuration::from_millis(6_250)
    );

    // A longer configured timeout wins.
    let config = GovernorConfig {
        idle_timeout: secs(300),
        ..GovernorConfig::default()
    };
    assert_eq!(governor_with(config).idle_timeout(at), secs(300));
}

// ---- Schedules and tiers ----------------------------------------------------

#[test]
fn full_tier_polls_overview_every_30_s_and_focus_every_10_s() {
    let mut gov = governor();
    let mut overview = Vec::new();
    let mut focus = Vec::new();
    let mut now = t0();
    let end = t0() + secs(60);
    while now <= end {
        let d = gov.decide(now, &[selecting(now, 50.0, 8.0)]);
        assert_eq!(d.tier, Tier::Full);
        assert_eq!(d.next_poll_s(), 30);
        for p in d.polls().collect::<Vec<_>>() {
            match p.lane {
                Lane::Overview => overview.push(now),
                Lane::Focus => focus.push(now),
            }
            gov.record_poll(now, &p, ok(None));
        }
        // Decide again after recording, as the caller loop does.
        now = gov
            .decide(now, &[selecting(now, 50.0, 8.0)])
            .wake_at()
            .unwrap();
    }
    let at = |s: &[i64]| s.iter().map(|&n| t0() + secs(n)).collect::<Vec<_>>();
    assert_eq!(overview, at(&[0, 30, 60]));
    assert_eq!(focus, at(&[0, 10, 20, 30, 40, 50, 60]));
}

#[test]
fn tier_boundaries_follow_the_percentages() {
    let cases = [
        (4_000, Tier::Full),
        (2_001, Tier::Full),
        (2_000, Tier::Reduced),
        (600, Tier::Reduced),
        (599, Tier::Low),
        (404, Tier::Low),
        (403, Tier::Exhausted),
        (0, Tier::Exhausted),
    ];
    for (remaining, tier) in cases {
        assert_eq!(
            with_header(remaining).tier(t0()),
            tier,
            "{remaining} credits"
        );
    }
}

#[test]
fn reduced_tier_doubles_both_intervals() {
    let mut gov = with_header(1_500);
    let now = t0();
    let d = gov.decide(now, &[selecting(now, 50.0, 8.0)]);
    assert_eq!(d.tier, Tier::Reduced);
    assert_eq!(d.overview_interval, secs(60));
    assert_eq!(d.next_poll_s(), 60);
    send_all(&mut gov, now, &d, Some(1_495));
    let d = gov.decide(now + secs(1), &[selecting(now + secs(1), 50.0, 8.0)]);
    assert_eq!(d.overview, LaneAction::WaitUntil(now + secs(60)));
    assert_eq!(d.focus, LaneAction::WaitUntil(now + secs(20)));
}

#[test]
fn low_tier_quadruples_overview_and_turns_focus_off() {
    let mut gov = with_header(500);
    // Let the cold start run first.
    let d = gov.decide(t0(), &[selecting(t0(), 50.0, 8.0)]);
    assert_eq!(d.tier, Tier::Low);
    assert_eq!(d.focus, LaneAction::Off);
    assert_eq!(d.next_poll_s(), 120);
    send_all(&mut gov, t0(), &d, Some(496));
    let now = t0() + secs(1);
    let d = gov.decide(now, &[selecting(now, 50.0, 8.0)]);
    assert_eq!(d.overview, LaneAction::WaitUntil(t0() + secs(120)));
    assert_eq!(d.focus, LaneAction::Off);
}

#[test]
fn exhausted_budget_is_stale_and_probes_one_credit_per_hour() {
    let mut gov = with_header(401);
    let now = t0();
    let v = |at| selecting(at, 50.0, 8.0);
    let d = gov.decide(now, &[v(now)]);
    assert_eq!(d.tier, Tier::Exhausted);
    assert_eq!(d.status, Status::Stale);
    assert_eq!(d.next_poll_s(), 120);
    // The overview cold start fits in 401 credits and runs first.
    let cold = poll(d.overview);
    assert_eq!(cold.kind, PollKind::ColdStart);
    // The last spend (the header poll) was 2 h ago, so a probe is due.
    let probe = poll(d.focus);
    assert_eq!(probe.kind, PollKind::Probe);
    assert_eq!(probe.cost(), 1);
    gov.record_poll(now, &cold, ok(Some(397)));
    gov.record_poll(now, &probe, ok(Some(396)));

    let d = gov.decide(now + secs(5), &[v(now + secs(5))]);
    assert_eq!(d.overview, LaneAction::Off);
    assert_eq!(
        d.focus,
        LaneAction::WaitUntil(now + SignedDuration::from_hours(1))
    );

    let hour = now + SignedDuration::from_hours(1);
    let d = gov.decide(hour, &[v(hour)]);
    assert_eq!(poll(d.focus).kind, PollKind::Probe);
}

#[test]
fn slower_polling_to_save_credits_is_not_a_failure() {
    // Full, reduced and low: the governor polls as planned, so the status
    // is ok. Only the tier says that it saves credits.
    for (remaining, tier) in [
        (3_000, Tier::Full),
        (1_500, Tier::Reduced),
        (500, Tier::Low),
    ] {
        let mut gov = with_header(remaining);
        let d = gov.decide(t0(), &[viewer(t0())]);
        assert_eq!(d.tier, tier);
        assert_eq!(d.status, Status::Ok, "{tier}");
        assert_eq!(gov.status(t0()), Status::Ok, "{tier}");
    }
    assert_eq!(with_header(401).status(t0()), Status::Stale);
}

#[test]
fn a_429_pause_is_degraded_in_every_tier_that_polls() {
    for remaining in [3_000, 1_500, 500] {
        let mut gov = with_header(remaining);
        let now = t0();
        let d = gov.decide(now, &[viewer(now)]);
        gov.record_poll(
            now,
            &poll(d.overview),
            Outcome::RateLimited {
                retry_after: Some(secs(60)),
            },
        );
        assert_eq!(gov.status(now + secs(1)), Status::Degraded, "{remaining}");
        // Pause: 60 s plus the 3 s test jitter.
        assert_eq!(gov.status(now + secs(64)), Status::Ok, "{remaining}");
    }
}

#[test]
fn probe_without_a_focus_target_uses_the_view_centre() {
    let mut gov = with_header(100);
    let d = gov.decide(t0(), &[viewer(t0())]);
    let probe = poll(d.focus);
    let bbox = region(&probe);
    assert_eq!(probe.cost(), 1);
    // world_view() is centred on 5 N, 0 E.
    assert!((f64::midpoint(bbox.south().degrees(), bbox.north().degrees()) - 5.0).abs() < 1e-9);
    assert!(f64::midpoint(bbox.west().degrees(), bbox.east().degrees()).abs() < 1e-9);
}

#[test]
fn a_successful_probe_with_a_high_header_restores_the_full_rate() {
    let mut gov = with_header(100);
    let d = gov.decide(t0(), &[viewer(t0())]);
    let probe = poll(d.focus);
    gov.record_poll(t0(), &probe, ok(Some(3_900)));
    assert_eq!(gov.tier(t0()), Tier::Full);
    assert_eq!(gov.status(t0()), Status::Ok);
}

#[test]
fn overview_and_focus_never_overdraw_the_reserve_together() {
    let mut config = GovernorConfig::default();
    config.tiers.low_below_percent = 0; // stay in the reduced tier
    let mut gov = governor_with(config);
    let global = Poll {
        lane: Lane::Overview,
        query: StatesQuery::latest(Area::Global),
        kind: PollKind::Scheduled,
    };
    // 404 = reserve + 4: the overview fits, the focus poll after it does not.
    gov.record_poll(t0() - secs(61), &global, ok(Some(404)));
    let d = gov.decide(t0(), &[selecting(t0(), 50.0, 8.0)]);
    assert_eq!(d.tier, Tier::Reduced);
    assert_eq!(poll(d.overview).kind, PollKind::Scheduled);
    assert_eq!(d.focus, LaneAction::Off);
}

// ---- Balance ----------------------------------------------------------------

#[test]
fn balance_follows_the_header_and_the_spends_after_it() {
    let mut gov = governor();
    let p = Poll {
        lane: Lane::Overview,
        query: StatesQuery::latest(Area::Global),
        kind: PollKind::Scheduled,
    };
    // No header yet: the own ledger.
    gov.record_poll(t0() - secs(30), &p, ok(None));
    assert_eq!(gov.balance(t0() - secs(30)), 3_996);
    // Header higher than the ledger: the header wins.
    gov.record_poll(t0(), &p, ok(Some(4_000)));
    assert_eq!(gov.balance(t0()), 4_000);
    // Header lower than the ledger: the header wins.
    gov.record_poll(t0() + secs(30), &p, ok(Some(1_000)));
    assert_eq!(gov.balance(t0() + secs(30)), 1_000);
    // Spends without a header come off the header estimate.
    gov.record_poll(t0() + secs(60), &p, ok(None));
    assert_eq!(gov.balance(t0() + secs(60)), 996);
    gov.record_poll(t0() + secs(90), &p, Outcome::Failed);
    assert_eq!(gov.balance(t0() + secs(90)), 992);
}

fn overview_poll() -> Poll {
    Poll {
        lane: Lane::Overview,
        query: StatesQuery::latest(Area::Global),
        kind: PollKind::Scheduled,
    }
}

/// A governor whose own ledger is nearly empty: 950 charged failures, 30 s
/// apart, ending at the returned time. No response ever carried a header.
fn with_drained_ledger() -> (Governor<FixedJitter>, Timestamp) {
    let mut gov = governor();
    let mut at = t0();
    for _ in 0..950 {
        at += secs(30);
        gov.record_poll(at, &overview_poll(), Outcome::Failed);
    }
    assert_eq!(gov.balance(at), 200);
    assert_eq!(gov.tier(at), Tier::Exhausted);
    (gov, at)
}

#[test]
fn two_hundred_unsent_polls_leave_the_balance_unchanged() {
    let mut gov = governor();
    let mut at = t0();
    for _ in 0..200 {
        at += secs(30);
        gov.record_poll(at, &overview_poll(), Outcome::NotSent);
    }
    assert_eq!(gov.balance(at), 4_000);
    assert_eq!(gov.ledger_spent(at), 0);
    assert_eq!(gov.tier(at), Tier::Full);
}

#[test]
fn unsent_polls_do_not_come_off_the_header_estimate() {
    let mut gov = governor();
    gov.record_poll(t0(), &overview_poll(), ok(Some(3_000)));
    for n in 1..=200 {
        gov.record_poll(t0() + secs(30 * n), &overview_poll(), Outcome::NotSent);
    }
    assert_eq!(gov.balance(t0() + secs(6_000)), 3_000);
}

#[test]
fn an_unsent_poll_still_waits_one_interval_before_the_retry() {
    let mut gov = governor();
    let first = gov.decide(t0(), &[viewer(t0())]);
    gov.record_poll(t0(), &poll(first.overview), Outcome::NotSent);
    let next = gov.decide(t0() + secs(1), &[viewer(t0() + secs(1))]);
    assert_eq!(next.overview, LaneAction::WaitUntil(t0() + secs(30)));
}

#[test]
fn a_failure_after_the_request_was_sent_is_still_charged() {
    let mut gov = governor();
    gov.record_poll(t0(), &overview_poll(), Outcome::Failed);
    assert_eq!(gov.balance(t0()), 3_996);
    assert_eq!(gov.ledger_spent(t0()), 4);
}

#[test]
fn a_header_above_the_ledger_raises_the_balance() {
    let (mut gov, at) = with_drained_ledger();
    let now = at + secs(30);
    gov.record_poll(now, &overview_poll(), ok(Some(3_000)));
    assert_eq!(gov.balance(now), 3_000);
}

#[test]
fn the_tier_leaves_exhausted_once_a_header_shows_credits() {
    let (mut gov, at) = with_drained_ledger();
    let now = at + SignedDuration::from_hours(1);
    let exhausted = gov.decide(now, &[viewer(now)]);
    assert_eq!(exhausted.tier, Tier::Exhausted);
    assert_eq!(exhausted.status, Status::Stale);
    // Only reserve polls run: the cold start and the hourly probe.
    let polls: Vec<Poll> = exhausted.polls().collect();
    assert!(polls.iter().all(|p| p.kind != PollKind::Scheduled));
    assert_ne!(polls, []);

    // OpenSky answers them: about 3,000 credits are left.
    for p in &polls {
        gov.record_poll(now, p, ok(Some(3_000)));
    }

    assert_eq!(gov.tier(now), Tier::Full);
    assert_eq!(gov.status(now), Status::Ok);
    let later = now + secs(30);
    let resumed = gov.decide(later, &[viewer(later)]);
    assert_eq!(resumed.tier, Tier::Full);
    assert_eq!(poll(resumed.overview).kind, PollKind::Scheduled);
}

#[test]
fn spends_after_a_header_come_off_it() {
    let (mut gov, at) = with_drained_ledger();
    let now = at + secs(30);
    gov.record_poll(now, &overview_poll(), ok(Some(3_000)));
    gov.record_poll(now + secs(30), &overview_poll(), ok(None));
    gov.record_poll(now + secs(60), &overview_poll(), Outcome::Failed);
    assert_eq!(gov.balance(now + secs(60)), 2_992);
}

#[test]
fn a_repeated_header_value_is_not_a_new_reading() {
    // The source reports the last value it saw. If responses stop carrying
    // the header, that old value must not count as fresh on every poll.
    let mut gov = governor();
    gov.record_poll(t0(), &overview_poll(), ok(Some(3_000)));
    for n in 1..=3 {
        gov.record_poll(t0() + secs(30 * n), &overview_poll(), ok(Some(3_000)));
    }
    assert_eq!(gov.balance(t0() + secs(90)), 2_988);
}

#[test]
fn an_expired_header_does_not_block_a_new_one_of_the_same_value() {
    let mut gov = governor();
    gov.record_poll(t0(), &overview_poll(), ok(Some(3_000)));
    let later = t0() + SignedDuration::from_hours(25);
    gov.record_poll(later, &overview_poll(), ok(Some(3_000)));
    assert_eq!(gov.balance(later), 3_000);
}

#[test]
fn a_header_older_than_24_hours_no_longer_raises_the_balance() {
    let (mut gov, at) = with_drained_ledger();
    let now = at + secs(30);
    gov.record_poll(now, &overview_poll(), ok(Some(3_000)));
    // 24 hours on, 100 charged failures in the last hour and no new header.
    let day = now + SignedDuration::from_hours(24);
    for n in 0..100 {
        gov.record_poll(day - secs(30 * n), &overview_poll(), Outcome::Failed);
    }
    assert_eq!(gov.balance(day), 3_600, "the ledger alone: 4,000 - 400");
}

#[test]
fn credits_come_back_after_24_hours() {
    let mut gov = governor();
    let p = Poll {
        lane: Lane::Overview,
        query: StatesQuery::latest(Area::Global),
        kind: PollKind::Scheduled,
    };
    gov.record_poll(t0(), &p, ok(Some(10)));
    assert_eq!(gov.balance(t0() + SignedDuration::from_hours(23)), 10);
    let day = t0() + SignedDuration::from_hours(24);
    assert_eq!(gov.balance(day), 4_000);
    gov.decide(day, &[]);
    assert!(gov.spends.is_empty(), "old spends are pruned");
}

#[test]
fn rate_limited_polls_cost_nothing() {
    let mut gov = governor();
    let d = gov.decide(t0(), &[viewer(t0())]);
    gov.record_poll(
        t0(),
        &poll(d.overview),
        Outcome::RateLimited {
            retry_after: Some(secs(60)),
        },
    );
    assert_eq!(gov.balance(t0()), 4_000);
}

// ---- 429 --------------------------------------------------------------------

#[test]
fn a_429_pauses_only_its_lane_for_retry_after_plus_jitter() {
    let mut gov = governor();
    let now = t0();
    let v = |at| selecting(at, 50.0, 8.0);
    let d = gov.decide(now, &[v(now)]);
    gov.record_poll(now, &poll(d.overview), ok(Some(3_996)));
    gov.record_poll(
        now,
        &poll(d.focus),
        Outcome::RateLimited {
            retry_after: Some(secs(120)),
        },
    );
    let paused_until = now + secs(123); // 120 s + 3 s fixed jitter

    let d = gov.decide(now + secs(30), &[v(now + secs(30))]);
    assert_eq!(d.status, Status::Degraded);
    assert_eq!(d.focus, LaneAction::WaitUntil(paused_until));
    assert!(matches!(d.overview, LaneAction::Poll(_)));

    let d = gov.decide(paused_until, &[v(paused_until)]);
    assert_eq!(d.status, Status::Ok);
    assert!(matches!(d.focus, LaneAction::Poll(_)));
}

#[test]
fn a_429_without_retry_after_uses_the_default_pause() {
    let mut gov = governor();
    let d = gov.decide(t0(), &[viewer(t0())]);
    gov.record_poll(
        t0(),
        &poll(d.overview),
        Outcome::RateLimited { retry_after: None },
    );
    let d = gov.decide(t0() + secs(1), &[viewer(t0() + secs(1))]);
    assert_eq!(d.overview, LaneAction::WaitUntil(t0() + secs(303)));
    assert_eq!(d.status, Status::Degraded);
}

#[test]
fn jitter_is_capped_at_the_configured_maximum() {
    let mut gov = Governor::new(GovernorConfig::default(), FixedJitter(secs(60))).unwrap();
    let d = gov.decide(t0(), &[viewer(t0())]);
    gov.record_poll(
        t0(),
        &poll(d.overview),
        Outcome::RateLimited {
            retry_after: Some(secs(5)),
        },
    );
    let d = gov.decide(t0(), &[viewer(t0())]);
    assert_eq!(d.overview, LaneAction::WaitUntil(t0() + secs(15)));
}

#[test]
fn seeded_jitter_stays_in_range_and_varies() {
    let mut jitter = SeededJitter::new(42);
    let max = secs(10);
    let samples: Vec<_> = (0..1_000).map(|_| jitter.sample(max)).collect();
    assert!(
        samples
            .iter()
            .all(|s| *s >= SignedDuration::ZERO && *s <= max)
    );
    assert!(samples.iter().any(|s| *s < secs(2)));
    assert!(samples.iter().any(|s| *s > secs(8)));
    assert_eq!(
        SeededJitter::new(1).sample(SignedDuration::ZERO),
        SignedDuration::ZERO
    );
    assert_eq!(SeededJitter::new(1).sample(secs(-1)), SignedDuration::ZERO);
}

// ---- Focus area -------------------------------------------------------------

#[test]
fn focus_box_is_centred_on_the_selection_and_costs_one_credit() {
    let mut gov = governor();
    let d = gov.decide(t0(), &[selecting(t0(), 50.0, 8.0)]);
    let p = poll(d.focus);
    assert_eq!(p.cost(), 1);
    assert_eq!(region(&p), BoundingBox::new(47.5, 5.5, 52.5, 10.5).unwrap());
}

#[test]
fn focus_box_shifts_inside_the_poles_and_the_antimeridian() {
    let gov = governor();
    let target = |lat, lon| gov.focus_target(&selecting(t0(), lat, lon)).unwrap();
    assert_eq!(
        target(89.0, 179.0),
        BoundingBox::new(85.0, 175.0, 90.0, 180.0).unwrap()
    );
    assert_eq!(
        target(-90.0, -180.0),
        BoundingBox::new(-90.0, -180.0, -85.0, -175.0).unwrap()
    );
}

#[test]
fn a_zoomed_viewport_is_the_focus_box() {
    let mut gov = governor();
    let zoomed = BoundingBox::new(40.0, -75.0, 44.0, -70.0).unwrap(); // 20 sq deg
    let d = gov.decide(
        t0(),
        &[Viewer {
            view: zoomed,
            selected: None,
            last_seen: t0(),
        }],
    );
    assert_eq!(region(&poll(d.focus)), zoomed);
}

#[test]
fn a_view_just_over_25_square_degrees_gets_no_focus() {
    let mut gov = governor();
    let view = BoundingBox::new(40.0, -75.0, 45.0, -69.9).unwrap();
    let d = gov.decide(
        t0(),
        &[Viewer {
            view,
            selected: None,
            last_seen: t0(),
        }],
    );
    assert_eq!(d.focus, LaneAction::Off);
}

#[test]
fn the_most_recent_viewer_with_a_target_sets_the_focus() {
    let mut gov = governor();
    let older = selecting(t0() - secs(20), 10.0, 10.0);
    let newer = selecting(t0() - secs(5), -30.0, 140.0);
    let newest_without_target = viewer(t0());
    let d = gov.decide(t0(), &[older, newest_without_target, newer]);
    let bbox = region(&poll(d.focus));
    assert!((f64::midpoint(bbox.south().degrees(), bbox.north().degrees()) + 30.0).abs() < 1e-9);
}

// ---- Properties ---------------------------------------------------------------

proptest! {
    #[test]
    fn tiers_and_intervals_are_monotone_in_the_balance(a in 0u32..=4_000, b in 0u32..=4_000) {
        let (low, high) = (a.min(b), a.max(b));
        let (gl, gh) = (with_header(low), with_header(high));
        prop_assert!(gl.tier(t0()) <= gh.tier(t0()));
        prop_assert!(gl.overview_interval(t0()) >= gh.overview_interval(t0()));
        let focus = |g: &Governor<FixedJitter>| g.focus_interval_for(g.tier(t0()));
        match (focus(&gl), focus(&gh)) {
            (Some(l), Some(h)) => prop_assert!(l >= h),
            (Some(_), None) => prop_assert!(false, "focus on at the lower balance only"),
            _ => {}
        }
    }

    #[test]
    fn tiers_never_speed_up_the_configured_intervals(
        overview in 5i64..600, focus in 5i64..600, reduced in 1i32..5, extra in 0i32..5,
        balance in 0u32..=4_000,
    ) {
        let config = GovernorConfig {
            overview_interval: secs(overview),
            focus_interval: secs(focus),
            // validate() wants it no shorter than the overview interval.
            follow_interval: secs(600),
            tiers: TierConfig {
                reduced_factor: reduced,
                low_overview_factor: reduced + extra,
                ..TierConfig::default()
            },
            ..GovernorConfig::default()
        };
        let mut gov = governor_with(config);
        gov.record_poll(
            t0() - SignedDuration::from_hours(1),
            &Poll { lane: Lane::Focus, query: StatesQuery::latest(Area::Global), kind: PollKind::Scheduled },
            ok(Some(balance)),
        );
        let tier = gov.tier(t0());
        prop_assert!(gov.overview_interval(t0()) >= secs(overview));
        prop_assert!(gov.overview_interval(t0()) >= MIN_INTERVAL);
        if let Some(f) = gov.focus_interval_for(tier) {
            prop_assert!(f >= secs(focus));
        }
    }
}

/// A viewing session: a viewer that sends a heartbeat every 5 s.
#[derive(Debug, Clone)]
struct Session {
    start: i64,
    len: i64,
    selected: Option<(f64, f64)>,
    zoomed: bool,
}

impl Session {
    fn viewer(&self, now_s: i64) -> Option<Viewer> {
        if now_s < self.start || now_s >= self.start + self.len {
            return None;
        }
        let beat = self.start + (now_s - self.start) / 5 * 5;
        let view = if self.zoomed {
            BoundingBox::new(40.0, -75.0, 44.0, -70.0).unwrap()
        } else {
            world_view()
        };
        Some(Viewer {
            view,
            selected: self.selected.map(|(lat, lon)| position(lat, lon)),
            last_seen: t0() + secs(beat),
        })
    }
}

/// OpenSky with a true rolling 24-hour budget.
struct FakeOpenSky {
    budget: u32,
    spends: Vec<(Timestamp, u32)>,
}

impl FakeOpenSky {
    fn used(&self, now: Timestamp) -> u32 {
        self.spends
            .iter()
            .filter(|(at, _)| *at > now - BUDGET_WINDOW)
            .map(|(_, c)| c)
            .sum()
    }
}

/// The governor's polls, OpenSky's spends (both in time order) and the
/// count of 429s.
type Simulation = (Vec<(Timestamp, u32, Lane)>, Vec<(Timestamp, u32)>, u32);

/// Runs the governor from `t0()` for `hours` with `sessions`. OpenSky starts
/// with `preload` credits spent 12 hours earlier by someone else, which the
/// governor learns from one header. Returns the governor's polls, OpenSky's
/// spends and the count of 429s.
fn simulate(sessions: &[Session], hours: i64, report_header: bool, preload: u32) -> Simulation {
    let mut gov = governor();
    let earlier = t0() - SignedDuration::from_hours(12);
    let mut sky = FakeOpenSky {
        budget: 4_000,
        spends: vec![(earlier, preload)],
    };
    let p = Poll {
        lane: Lane::Focus,
        query: StatesQuery::latest(Area::Global),
        kind: PollKind::Scheduled,
    };
    sky.spends.push((earlier, p.cost()));
    gov.record_poll(earlier, &p, ok(Some(4_000 - sky.used(earlier))));
    let mut log = Vec::new();
    let mut rejected = 0;
    let end = hours * 3_600;
    let mut now_s = 0i64;
    while now_s <= end {
        let now = t0() + secs(now_s);
        let viewers: Vec<Viewer> = sessions.iter().filter_map(|s| s.viewer(now_s)).collect();
        let d = gov.decide(now, &viewers);
        let polls: Vec<Poll> = d.polls().collect();
        for p in &polls {
            let cost = p.cost();
            if sky.used(now) + cost > sky.budget {
                rejected += 1;
                gov.record_poll(
                    now,
                    p,
                    Outcome::RateLimited {
                        retry_after: Some(secs(600)),
                    },
                );
                continue;
            }
            sky.spends.push((now, cost));
            log.push((now, cost, p.lane));
            let remaining = report_header.then(|| sky.budget - sky.used(now));
            gov.record_poll(now, p, ok(remaining));
        }
        if !polls.is_empty() {
            // Decide again at the same time, as the caller loop does.
            continue;
        }
        let next = d.wake_at().map_or(now_s + 15, |at| {
            at.duration_since(t0()).as_secs().max(now_s + 1)
        });
        now_s = next.min(now_s + 15);
    }
    (log, sky.spends, rejected)
}

/// The largest spend in any rolling 24-hour window. `spends` is in time order.
fn max_window(spends: &[(Timestamp, u32)]) -> u32 {
    let mut max = 0;
    let mut start = 0;
    let mut sum = 0;
    for &(at, cost) in spends {
        sum += cost;
        while spends[start].0 <= at - BUDGET_WINDOW {
            sum -= spends[start].1;
            start += 1;
        }
        max = max.max(sum);
    }
    max
}

#[test]
fn continuous_demand_for_24_hours_stays_within_budget() {
    let always = Session {
        start: 0,
        len: 24 * 3_600 + 1,
        selected: Some((50.0, 8.0)),
        zoomed: false,
    };
    let (log, spends, rejected) = simulate(&[always], 24, true, 0);
    let total: u32 = log.iter().map(|(_, c, _)| c).sum();
    assert!(total <= 4_000, "spent {total}");
    assert!(max_window(&spends) <= 4_000);
    assert_eq!(rejected, 0);
    // The full rate runs first: the first hour spends 840 credits (+/- one poll).
    let first_hour: u32 = log
        .iter()
        .filter(|(at, _, _)| *at < t0() + SignedDuration::from_hours(1))
        .map(|(_, c, _)| c)
        .sum();
    assert!(
        (835..=845).contains(&first_hour),
        "first hour spent {first_hour}"
    );
    // Scheduled spending stops at the reserve; only probes go below it.
    // The governor's ledger also holds the 4-credit setup poll from t0 - 12 h.
    assert!(total >= 4_000 - 4 - 400 - 4, "spent only {total}");
}

#[test]
fn continuous_demand_for_48_hours_respects_every_rolling_window() {
    let always = Session {
        start: 0,
        len: 48 * 3_600 + 1,
        selected: None,
        zoomed: true,
    };
    let (log, spends, rejected) = simulate(&[always], 48, false, 0);
    assert!(
        max_window(&spends) <= 4_000,
        "max window {}",
        max_window(&spends)
    );
    assert_eq!(rejected, 0);
    // Credits come back, so polling resumes on the second day.
    assert!(log.iter().any(|(at, _, lane)| {
        *lane == Lane::Overview && *at > t0() + SignedDuration::from_hours(30)
    }));
}

fn session() -> impl Strategy<Value = Session> {
    (
        0i64..40 * 3_600,
        60i64..12 * 3_600,
        proptest::option::of((-89.0..89.0f64, -179.0..179.0f64)),
        any::<bool>(),
    )
        .prop_map(|(start, len, selected, zoomed)| Session {
            start,
            len,
            selected,
            zoomed,
        })
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(16))]

    #[test]
    fn random_demand_never_exceeds_the_budget_in_any_24_hours(
        sessions in proptest::collection::vec(session(), 1..5),
        report_header in any::<bool>(),
        preload in prop_oneof![Just(0u32), 0u32..3_996],
    ) {
        let (log, spends, rejected) = simulate(&sessions, 48, report_header, preload);
        let max = max_window(&spends);
        prop_assert!(max <= 4_000, "max window {max}");
        // FakeOpenSky answers 429 to any overdraw; the governor never causes one.
        prop_assert_eq!(rejected, 0, "the governor overdrew OpenSky");
        // No lane polls faster than its full-rate interval.
        for lane in [Lane::Overview, Lane::Focus] {
            let times: Vec<_> = log.iter().filter(|(_, _, l)| *l == lane).map(|(t, _, _)| *t).collect();
            let min = if lane == Lane::Overview { secs(30) } else { secs(10) };
            for pair in times.windows(2) {
                prop_assert!(pair[1].duration_since(pair[0]) >= min, "{lane:?} polled too fast");
            }
        }
    }
}

// ---- B-1: an active viewer is never left without a poll ---------------------

proptest! {
    /// Whatever the balance, the history and the 429 pauses, a decision for
    /// an active viewer either polls or names a time to decide again. A
    /// decision with neither would leave the polling loop asleep until the
    /// viewer changes its view.
    #[test]
    fn an_active_viewer_always_gets_a_poll_or_a_wake_time(
        remaining in 0u32..=4_000,
        overview_ago_s in proptest::option::of(0i64..=7_200),
        cold_start_ago_s in proptest::option::of(0i64..=7_200),
        overview_429_ago_s in proptest::option::of(0i64..=600),
        selected in any::<bool>(),
        steps in 1usize..=6,
    ) {
        let mut gov = with_header(remaining);
        let now = t0();
        let global = Poll {
            lane: Lane::Overview,
            query: StatesQuery::latest(Area::Global),
            kind: PollKind::Scheduled,
        };
        if let Some(ago) = overview_ago_s {
            gov.record_poll(now - secs(ago), &global, ok(None));
        }
        if let Some(ago) = cold_start_ago_s {
            let cold = Poll { kind: PollKind::ColdStart, ..global };
            gov.record_poll(now - secs(ago), &cold, Outcome::Failed);
        }
        if let Some(ago) = overview_429_ago_s {
            gov.record_poll(
                now - secs(ago),
                &global,
                Outcome::RateLimited { retry_after: Some(secs(60)) },
            );
        }
        let mut at = now;
        for _ in 0..steps {
            let watcher = if selected { selecting(at, 50.0, 8.6) } else { viewer(at) };
            let decision = gov.decide(at, &[watcher]);
            let polls: Vec<Poll> = decision.polls().collect();
            prop_assert!(
                !polls.is_empty() || decision.wake_at().is_some(),
                "no poll and no wake time: {decision:?}",
            );
            if let Some(wake) = decision.wake_at() {
                prop_assert!(wake > at, "a wake time in the past: {decision:?}");
            }
            for p in &polls {
                gov.record_poll(at, p, ok(None));
            }
            at = decision.wake_at().unwrap_or(at + secs(1)).max(at + secs(1));
        }
    }
}

#[test]
fn the_overview_can_poll_unless_paused_or_out_of_budget() {
    let now = t0();
    assert!(with_header(4_000).overview_can_poll(now));
    assert!(
        with_header(500).overview_can_poll(now),
        "the low tier still polls"
    );
    assert!(!with_header(100).overview_can_poll(now), "exhausted");

    let mut gov = with_header(4_000);
    let global = Poll {
        lane: Lane::Overview,
        query: StatesQuery::latest(Area::Global),
        kind: PollKind::Scheduled,
    };
    gov.record_poll(
        now,
        &global,
        Outcome::RateLimited {
            retry_after: Some(secs(60)),
        },
    );
    assert!(!gov.overview_can_poll(now + secs(30)), "paused after a 429");
    assert!(gov.overview_can_poll(now + secs(64)));
}

#[test]
fn an_exhausted_budget_still_allows_a_pending_cold_start() {
    let mut gov = with_header(100);
    let decision = gov.decide(t0(), &[viewer(t0())]);
    assert_eq!(poll(decision.overview).kind, PollKind::ColdStart);
    assert!(gov.overview_can_poll(t0()));
}

// ---- Followed aircraft (F-21) ----------------------------------------------

/// Sends every poll the governor asks for while only followers want data,
/// for `hours`, and returns the times in seconds and the kinds.
fn follow_only(gov: &mut Governor<FixedJitter>, hours: i64) -> Vec<(i64, PollKind)> {
    let mut sent = Vec::new();
    let mut now = t0();
    let end = t0() + SignedDuration::from_hours(hours);
    while now < end {
        let decision = gov.decide_following(now, &[], true);
        for p in decision.polls().collect::<Vec<_>>() {
            sent.push((now.duration_since(t0()).as_secs(), p.kind));
            gov.record_poll(now, &p, ok(None));
        }
        now = decision
            .wake_at()
            .unwrap_or(now + secs(10))
            .max(now + secs(1));
    }
    sent
}

#[test]
fn followers_alone_get_one_global_poll_every_five_minutes() {
    let mut gov = governor();
    let sent = follow_only(&mut gov, 1);
    let times: Vec<i64> = sent.iter().map(|(at, _)| *at).collect();
    assert_eq!(times, (0..12).map(|i| i * 300).collect::<Vec<_>>());
    assert!(sent.iter().all(|(_, kind)| *kind == PollKind::Follow));
    // The bound the budget model uses: 48 credits an hour, for everybody.
    assert_eq!(gov.ledger_spent(t0() + secs(3_600)), 48);
}

#[test]
fn a_recent_overview_is_reused_for_followers() {
    let mut gov = governor();
    let decision = gov.decide(t0(), &[viewer(t0())]);
    send_all(&mut gov, t0(), &decision, None);
    // The viewer left; its last global snapshot covers every followed aircraft.
    let decision = gov.decide_following(t0() + secs(200), &[], true);
    assert_eq!(decision.overview, LaneAction::WaitUntil(t0() + secs(300)));
    assert_eq!(decision.focus, LaneAction::Off);
}

#[test]
fn followers_change_nothing_while_a_viewer_is_active() {
    let (mut with, mut without) = (governor(), governor());
    for step in 0..200 {
        let now = t0() + secs(step * 5);
        let viewers = [selecting(now, 50.0, 8.0)];
        let a = with.decide_following(now, &viewers, true);
        let b = without.decide(now, &viewers);
        assert_eq!(a, b, "at {step}");
        send_all(&mut with, now, &a, None);
        send_all(&mut without, now, &b, None);
    }
}

#[test]
fn nobody_watching_or_following_means_no_poll() {
    let mut gov = governor();
    let decision = gov.decide_following(t0(), &[], false);
    assert_eq!(decision.overview, LaneAction::Off);
    assert_eq!(decision.wake_at(), None);
}

#[test]
fn follow_polls_slow_down_and_stop_as_the_budget_falls() {
    // Reduced: every ten minutes.
    let mut gov = with_header(1_900);
    assert_eq!(gov.follow_interval(t0()), Some(secs(600)));
    let decision = gov.decide_following(t0(), &[], true);
    send_all(&mut gov, t0(), &decision, None);
    let decision = gov.decide_following(t0() + secs(1), &[], true);
    assert_eq!(decision.overview, LaneAction::WaitUntil(t0() + secs(600)));
    // Low and exhausted: the credits left are for viewers.
    for remaining in [599, 403, 0] {
        let mut gov = with_header(remaining);
        let decision = gov.decide_following(t0(), &[], true);
        assert_eq!(decision.overview, LaneAction::Off, "{remaining}");
        assert_eq!(decision.focus, LaneAction::Off, "{remaining}");
    }
}

#[test]
fn followers_never_spend_the_credits_of_the_low_tier() {
    let mut gov = governor();
    let sent = follow_only(&mut gov, 24);
    assert!(sent.len() <= 288);
    assert!(gov.balance(t0() + SignedDuration::from_hours(24)) >= 600);
}

#[test]
fn a_429_or_a_failure_backs_follow_polls_off() {
    let mut gov = governor();
    let p = poll(gov.decide_following(t0(), &[], true).overview);
    gov.record_poll(
        t0(),
        &p,
        Outcome::RateLimited {
            retry_after: Some(secs(900)),
        },
    );
    let decision = gov.decide_following(t0() + secs(1), &[], true);
    assert_eq!(decision.overview, LaneAction::WaitUntil(t0() + secs(903)));

    let mut gov = governor();
    let p = poll(gov.decide_following(t0(), &[], true).overview);
    gov.record_poll(t0(), &p, Outcome::Failed);
    let decision = gov.decide_following(t0() + secs(1), &[], true);
    assert_eq!(decision.overview, LaneAction::WaitUntil(t0() + secs(300)));
}
