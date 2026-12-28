//! Keeps `docs/event-driven-delivery-adr.md` true: the decision rests on the
//! contract's endpoints and on the polling and store defaults, so a change to
//! one of them must bring the reader back to the decision.

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};

use jiff::SignedDuration;

use sky_karen::live::StoreConfig;
use sky_karen::live::governor::GovernorConfig;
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

#[test]
fn the_upstream_cost_follows_from_the_governor() {
    let config = GovernorConfig::default();
    let per_hour = |interval: SignedDuration, cost: u32| {
        i64::from(cost) * SignedDuration::from_hours(1).as_secs() / interval.as_secs()
    };
    let overview_cost = StatesQuery::latest(Area::Global).cost();
    let expected = |name: &str, overview_factor: i32, focus_factor: Option<i32>| {
        let overview = per_hour(config.overview_interval * overview_factor, overview_cost);
        // A focus box is at most 25 square degrees: 1 credit.
        let focus = focus_factor.map_or(0, |f| per_hour(config.focus_interval * f, 1));
        vec![
            name.to_owned(),
            overview.to_string(),
            focus.to_string(),
            (overview + focus).to_string(),
        ]
    };

    let written = rows(&section(&adr(), "Upstream credits"));
    for row in [
        expected("Full", 1, Some(1)),
        expected(
            "Reduced",
            config.tiers.reduced_factor,
            Some(config.tiers.reduced_factor),
        ),
        expected("Low", config.tiers.low_overview_factor, None),
    ] {
        assert!(written.contains(&row), "no row {row:?}");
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
