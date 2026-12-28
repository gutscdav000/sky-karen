//! Keeps `docs/event-driven-delivery-adr.md` true: the decision rests on the
//! contract's endpoints and on the polling and store defaults, so a change to
//! one of them must bring the reader back to the decision.

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};

use jiff::{SignedDuration, Timestamp};

use sky_karen::domain::{BoundingBox, Latitude, Longitude, Position};
use sky_karen::live::StoreConfig;
use sky_karen::live::governor::{
    Governor, GovernorConfig, Lane, Outcome, Poll, PollKind, SeededJitter, Viewer,
};
use sky_karen::opensky::{Area, StatesQuery};

fn repository() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("..")
}

fn read(path: &str) -> String {
    let path = repository().join(path);
    std::fs::read_to_string(&path).unwrap_or_else(|e| panic!("{}: {e}", path.display()))
}

fn adr() -> String {
    read("docs/event-driven-delivery-adr.md")
}

/// The text of the section under `heading`, up to the next `## `.
fn section(text: &str, heading: &str) -> String {
    let marker = format!("\n## {heading}\n");
    let (_, rest) = text
        .split_once(&marker)
        .unwrap_or_else(|| panic!("no section {heading:?}"));
    rest.split("\n## ").next().unwrap_or(rest).to_owned()
}

/// The cells of each table row of `text`, without the header rules.
fn rows(text: &str) -> Vec<Vec<String>> {
    text.lines()
        .filter_map(|line| line.strip_prefix('|')?.strip_suffix('|'))
        .map(|line| line.split('|').map(|c| c.trim().to_owned()).collect())
        .filter(|cells: &Vec<String>| !cells[0].starts_with("---"))
        .collect()
}

#[test]
fn every_contract_endpoint_is_listed_as_retained() {
    let contract: BTreeSet<String> = read("contracts/api-v1.openapi.yaml")
        .lines()
        .filter_map(|line| line.strip_prefix("  /")?.strip_suffix(':'))
        .map(|path| format!("`GET /{path}`"))
        .collect();
    assert!(!contract.is_empty(), "the contract has paths");

    let retained: BTreeSet<String> = rows(&section(&adr(), "Endpoints to retain"))
        .into_iter()
        .filter(|cells| cells[1] == "Shipped")
        .map(|cells| cells[0].clone())
        .collect();

    assert_eq!(retained, contract);
}

#[test]
fn the_polling_facts_are_the_defaults_in_the_code() {
    let governor = GovernorConfig::default();
    let store = StoreConfig::default();
    let seconds = |d: SignedDuration| format!("{} s", d.as_secs());
    let facts = [
        ("Overview poll", seconds(governor.overview_interval)),
        ("Focus poll", seconds(governor.focus_interval)),
        ("Viewer idle timeout", seconds(governor.idle_timeout)),
        ("Daily credits", governor.daily_budget.to_string()),
        ("Reserve credits", governor.reserve.to_string()),
        (
            "Positions kept per aircraft",
            store.samples_per_aircraft.to_string(),
        ),
        (
            "Epochs kept for world deltas",
            store.change_history.to_string(),
        ),
        ("Aircraft retention", seconds(store.retention)),
    ];

    let written = rows(&section(&adr(), "Polling facts"));
    for (name, value) in facts {
        let row = written
            .iter()
            .find(|cells| cells[0] == name)
            .unwrap_or_else(|| panic!("no row {name:?}"));
        assert_eq!(row[1], value, "{name}");
    }
}

/// The credits that one viewer of the whole world makes the governor spend in
/// an hour, from a balance of `balance` credits, which sets the tier.
fn credits_per_hour(balance: u32, selected: Option<Position>) -> u32 {
    let start: Timestamp = "2026-12-16T12:00:00Z".parse().unwrap();
    let mut governor = Governor::new(GovernorConfig::default(), SeededJitter::new(1)).unwrap();
    let earlier = Poll {
        lane: Lane::Overview,
        query: StatesQuery::latest(Area::Global),
        kind: PollKind::Scheduled,
    };
    let answer = |remaining| Outcome::Ok {
        remaining: Some(remaining),
    };
    governor.record_poll(
        start - SignedDuration::from_hours(2),
        &earlier,
        answer(balance),
    );
    let tier = governor.tier(start);

    let mut spent = 0;
    for second in 0..SignedDuration::from_hours(1).as_secs() {
        let now = start + SignedDuration::from_secs(second);
        let viewer = Viewer {
            view: BoundingBox::new(-90.0, -180.0, 90.0, 180.0).unwrap(),
            selected,
            last_seen: now,
        };
        let polls: Vec<Poll> = governor.decide(now, &[viewer]).polls().collect();
        for poll in polls {
            spent += poll.cost();
            governor.record_poll(now, &poll, answer(balance - spent));
        }
    }
    assert_eq!(governor.tier(start + SignedDuration::from_hours(1)), tier);
    spent
}

fn an_aircraft() -> Position {
    Position {
        latitude: Latitude::from_degrees(46.0).unwrap(),
        longitude: Longitude::from_degrees(3.0).unwrap(),
    }
}

#[test]
fn the_upstream_cost_is_what_the_governor_spends() {
    let written = rows(&section(&adr(), "Upstream credits"));
    for (tier, balance) in [("Full", 4_000), ("Reduced", 2_000), ("Low", 599)] {
        let overview = credits_per_hour(balance, None);
        let with_focus = credits_per_hour(balance, Some(an_aircraft()));
        let row = vec![
            tier.to_owned(),
            overview.to_string(),
            (with_focus - overview).to_string(),
            with_focus.to_string(),
        ];
        assert!(written.contains(&row), "no row {row:?}");
    }
}

/// The focus lane needs a selection or a small view, so a session that only
/// looks at the world must not be charged for it.
#[test]
fn the_load_model_separates_overview_cost_from_focus_cost() {
    let written = rows(&section(&adr(), "Load model"));
    for (name, selected) in [
        (
            "Upstream credits per hour, Full tier, no focus target",
            None,
        ),
        (
            "Upstream credits per hour, Full tier, with a focus target",
            Some(an_aircraft()),
        ),
    ] {
        let row = written
            .iter()
            .find(|cells| cells[0] == name)
            .unwrap_or_else(|| panic!("no row {name:?}"));
        let credits = credits_per_hour(4_000, selected).to_string();
        assert!(row[1..].iter().all(|cell| *cell == credits), "{row:?}");
    }
}

#[test]
fn every_relative_link_names_a_file() {
    let text = adr();
    let links: Vec<&str> = text
        .split("](")
        .skip(1)
        .filter_map(|rest| rest.split(')').next())
        .filter(|link| !link.starts_with("http") && !link.starts_with('#'))
        .collect();
    assert!(!links.is_empty(), "the decision cites the code");
    for link in links {
        let path = link.split('#').next().unwrap_or(link);
        assert!(
            repository().join("docs").join(path).exists(),
            "broken link: {link}"
        );
    }
}

/// An ingest between a snapshot read and a later subscription would reach
/// neither, so the proposed client must be subscribed before it reads.
#[test]
fn the_event_sequence_subscribes_before_it_reads_the_snapshot() {
    let contract = section(&adr(), "Event contract, only if approved later");
    let diagram = contract
        .split_once("```mermaid\n")
        .and_then(|(_, rest)| rest.split_once("```"))
        .map(|(diagram, _)| diagram)
        .expect("the contract has a sequence diagram");
    let step = |message: &str| {
        diagram
            .lines()
            .position(|line| line.contains(message))
            .unwrap_or_else(|| panic!("no step {message:?}"))
    };

    let subscribe = step("T->>S: GET /events");
    let connected = step("S-->>T: event: status");
    let first_read = step("T->>S: GET /live");
    assert!(
        subscribe < connected && connected < first_read,
        "subscribe at {subscribe}, connected at {connected}, first read at {first_read}"
    );
}
