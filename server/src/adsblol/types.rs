//! Public result types for the ADSB.lol client.

use jiff::Timestamp;

use crate::domain::{
    AircraftCategory, Callsign, Heading, Icao24, Meters, MetersPerSecond, Position, Squawk,
};

/// One aircraft to ask a route for: what it transmits and where it is now.
/// ADSB.lol uses the position to pick between flights that share a callsign.
#[derive(Debug, Clone, PartialEq)]
pub struct RouteQuery {
    /// The callsign the aircraft transmits now.
    pub callsign: Callsign,
    /// The aircraft's current position.
    pub position: Position,
}

/// A route that ADSB.lol knows for a callsign: every airport in flight order,
/// origin first and destination last. Always at least two airports.
///
/// The data is vradarserver standing-data, as served by ADSB.lol. Show
/// ADSB.lol (`ODbL` 1.0) as its source.
#[derive(Debug, Clone, PartialEq)]
pub struct FlightRoute {
    /// The callsign this route is for, as it was asked.
    pub callsign: Callsign,
    /// The airports in flight order.
    pub airports: Vec<RouteAirport>,
}

impl FlightRoute {
    /// The airport positions in flight order, for a plausibility check.
    #[must_use]
    pub fn positions(&self) -> Vec<Position> {
        self.airports.iter().map(|a| a.position).collect()
    }
}

/// One airport of a [`FlightRoute`].
#[derive(Debug, Clone, PartialEq)]
pub struct RouteAirport {
    /// The code the route uses, normally the four-letter ICAO code, such as
    /// `EDDF`. Uppercase.
    pub code: String,
    /// The three-letter IATA code, such as `FRA`, when it has one.
    pub iata: Option<String>,
    /// The airport's name, when known.
    pub name: Option<String>,
    /// The airport's reference point.
    pub position: Position,
}

/// Which part of an aircraft's stored trace to fetch.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TraceSpan {
    /// Every stored point. ADSB.lol keeps about one day; the exact window is
    /// not documented. Updated a few minutes behind [`TraceSpan::Recent`].
    Full,
    /// Only the most recent points, roughly the last quarter hour.
    Recent,
}

impl TraceSpan {
    pub(super) const fn path_segment(self) -> &'static str {
        match self {
            Self::Full => "full",
            Self::Recent => "recent",
        }
    }
}

/// One aircraft's stored positions, as ADSB.lol recorded them.
#[derive(Debug, Clone, PartialEq)]
pub struct Trace {
    /// Transponder address.
    pub icao24: Icao24,
    /// What ADSB.lol's aircraft database knows about the airframe.
    pub aircraft: AircraftInfo,
    /// Points in time order.
    pub points: Vec<TracePoint>,
}

impl Trace {
    /// Splits the points into legs (flights). ADSB.lol marks the first point
    /// of each new leg; points before the first mark form the first leg.
    pub fn legs(&self) -> impl Iterator<Item = &[TracePoint]> {
        let mut rest = self.points.as_slice();
        std::iter::from_fn(move || {
            if rest.is_empty() {
                return None;
            }
            let end = rest
                .iter()
                .skip(1)
                .position(|p| p.new_leg)
                .map_or(rest.len(), |i| i + 1);
            let (leg, tail) = rest.split_at(end);
            rest = tail;
            Some(leg)
        })
    }
}

/// Airframe details from ADSB.lol's aircraft database. Every field is
/// optional because the database does not know every address.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct AircraftInfo {
    /// Registration, such as `N958QS`.
    pub registration: Option<String>,
    /// ICAO type designator, such as `C680`.
    pub type_code: Option<String>,
    /// Long type name.
    pub description: Option<String>,
    /// Registered owner or operator.
    pub owner_operator: Option<String>,
    /// Year of manufacture, as text.
    pub year: Option<String>,
    /// Database flags.
    pub flags: DatabaseFlags,
}

/// ADSB.lol's database flags for an airframe.
#[allow(clippy::struct_excessive_bools)] // four independent flags from one bitfield
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct DatabaseFlags {
    /// Military aircraft.
    pub military: bool,
    /// Marked as interesting.
    pub interesting: bool,
    /// Uses a Privacy ICAO Address (PIA).
    pub privacy_address: bool,
    /// On the FAA LADD (Limiting Aircraft Data Displayed) list.
    pub ladd: bool,
}

/// One stored position.
#[derive(Debug, Clone, PartialEq)]
pub struct TracePoint {
    /// When the aircraft was here.
    pub time: Timestamp,
    /// Where it was.
    pub position: Position,
    /// Altitude, or `None` if not reported.
    pub altitude: Option<Altitude>,
    /// Geometric (GNSS) altitude, when reported separately.
    pub geometric_altitude: Option<Meters>,
    /// Speed over ground.
    pub ground_speed: Option<MetersPerSecond>,
    /// Direction of travel over ground. On the ground ADSB.lol stores the
    /// true heading here instead.
    pub true_track: Option<Heading>,
    /// Climb (positive) or descent (negative) rate.
    pub vertical_rate: Option<VerticalRate>,
    /// ADSB.lol marked the position as stale (old when stored).
    pub stale: bool,
    /// The first point of a new leg (flight).
    pub new_leg: bool,
    /// How the position was obtained.
    pub source: Option<PositionSource>,
    /// The callsign last reported on this leg. ADSB.lol only includes it on
    /// some points; the client carries it forward until the leg ends.
    pub callsign: Option<Callsign>,
    /// The squawk last reported on this leg, carried forward like `callsign`.
    pub squawk: Option<Squawk>,
    /// The emitter category last reported, carried forward across legs.
    pub category: Option<AircraftCategory>,
}

/// An altitude, keeping the ground state and the reference apart.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Altitude {
    /// The aircraft reported being on the ground.
    Ground,
    /// Pressure altitude.
    Barometric(Meters),
    /// GNSS altitude, used when no barometric value was available.
    Geometric(Meters),
}

/// A vertical rate and the sensor it came from.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum VerticalRate {
    /// From the barometric altimeter.
    Barometric(MetersPerSecond),
    /// From GNSS.
    Geometric(MetersPerSecond),
}

/// How a position was obtained. ADSB.lol reports finer-grained readsb source
/// names; they are grouped here.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum PositionSource {
    /// Broadcast by the aircraft (ADS-B).
    AdsB,
    /// ADS-B rebroadcast by a ground station (ADS-R).
    AdsR,
    /// Supplied by a ground surveillance system (TIS-B).
    TisB,
    /// Multilateration from several receivers.
    Mlat,
    /// Satellite contract reporting (ADS-C).
    AdsC,
    /// Any other or unknown source.
    Other,
}
