//! The client's aircraft taxonomy (F-23) on the server: one category per
//! aircraft, from its address, callsign and ICAO type.
//!
//! The rules are those of `client/src/domain/category.ts` and the lists come
//! from the client (see [`tables`](super::tables)). `tests/stats.rs` checks
//! every combination against the client's answers. A rule needs positive
//! evidence; without it the category is [`Category::Unknown`], never a guess.

use std::collections::HashMap;
use std::sync::LazyLock;

use super::tables::{MILITARY_BLOCKS, OPERATORS, TYPES};
use crate::domain::Icao24;

/// What an aircraft is used for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[allow(missing_docs)]
pub enum Category {
    Passenger,
    Cargo,
    Military,
    Business,
    General,
    Helicopter,
    Glider,
    LighterThanAir,
    Drone,
    Ground,
    Other,
    Unknown,
}

impl Category {
    /// Every category, in the client's display order.
    pub const ALL: [Self; 12] = [
        Self::Passenger,
        Self::Cargo,
        Self::Military,
        Self::Business,
        Self::General,
        Self::Helicopter,
        Self::Glider,
        Self::LighterThanAir,
        Self::Drone,
        Self::Ground,
        Self::Other,
        Self::Unknown,
    ];

    /// The id that the client and the API use.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Passenger => "passenger",
            Self::Cargo => "cargo",
            Self::Military => "military",
            Self::Business => "business",
            Self::General => "general",
            Self::Helicopter => "helicopter",
            Self::Glider => "glider",
            Self::LighterThanAir => "lighter-than-air",
            Self::Drone => "drone",
            Self::Ground => "ground",
            Self::Other => "other",
            Self::Unknown => "unknown",
        }
    }
}

/// What a type designator says about an aircraft's use.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Group {
    Airliner,
    BusinessJet,
    Cargo,
    /// Airliners also flown as converted freighters: tells nothing.
    Converted,
    Drone,
    /// Airliners also built as freighters: tells nothing.
    Freighter,
    GeneralAviation,
    Glider,
    GroundVehicle,
    Helicopter,
    LighterThanAir,
    Military,
    Other,
    /// Light aircraft that also fly for airlines: tells nothing.
    Utility,
}

/// What the flights of an operator are.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Kind {
    Cargo,
    Passenger,
    /// Passenger airline that also flies freighters.
    Mixed,
    Government,
}

static GROUPS: LazyLock<HashMap<&str, Group>> = LazyLock::new(|| TYPES.iter().copied().collect());
static KINDS: LazyLock<HashMap<&str, (&'static str, Kind)>> = LazyLock::new(|| {
    OPERATORS
        .iter()
        .map(|&(code, name, kind)| (code, (name, kind)))
        .collect()
});

/// The ICAO designator of the operator, from an airline-style callsign:
/// three letters, then a digit (`DLH4AB` gives `DLH`).
#[must_use]
pub fn airline_designator(callsign: &str) -> Option<&str> {
    let bytes = callsign.as_bytes();
    (bytes.len() > 3 && bytes[..3].iter().all(u8::is_ascii_uppercase) && bytes[3].is_ascii_digit())
        .then(|| &callsign[..3])
}

/// The name of the operator with this ICAO designator, if it is listed.
#[must_use]
pub fn operator_name(designator: &str) -> Option<&'static str> {
    KINDS.get(designator).map(|(name, _)| *name)
}

fn in_military_block(icao24: Icao24) -> bool {
    let address = icao24.value();
    let after = MILITARY_BLOCKS.partition_point(|(first, _)| *first <= address);
    after > 0 && address <= MILITARY_BLOCKS[after - 1].1
}

/// The category of an aircraft; [`Category::Unknown`] when its data does not
/// tell.
#[must_use]
pub fn category_of(icao24: Icao24, callsign: Option<&str>, type_code: Option<&str>) -> Category {
    let group = type_code.and_then(|code| GROUPS.get(code)).copied();
    // Types that decide before the operator and the address do.
    match group {
        Some(Group::Drone) => return Category::Drone,
        Some(Group::LighterThanAir) => return Category::LighterThanAir,
        Some(Group::Glider) => return Category::Glider,
        Some(Group::GroundVehicle) => return Category::Ground,
        Some(Group::Military) => return Category::Military,
        _ => {}
    }
    let kind = callsign
        .and_then(airline_designator)
        .and_then(|designator| KINDS.get(designator))
        .map(|(_, kind)| *kind);
    if kind == Some(Kind::Government) || in_military_block(icao24) {
        return Category::Military;
    }
    match (group, kind) {
        (Some(Group::Helicopter), _) => Category::Helicopter,
        (_, Some(Kind::Cargo)) | (Some(Group::Cargo), _) => Category::Cargo,
        (Some(Group::BusinessJet), _) => Category::Business,
        (Some(Group::GeneralAviation), _) => Category::General,
        (Some(Group::Other), _) => Category::Other,
        // An airline with freighters: only a type that no freighter shares
        // tells.
        (_, Some(Kind::Passenger)) | (Some(Group::Airliner), Some(Kind::Mixed)) => {
            Category::Passenger
        }
        _ => Category::Unknown,
    }
}
