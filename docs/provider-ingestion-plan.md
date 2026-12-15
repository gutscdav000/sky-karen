# Provider ingestion plan

Planning and endpoint discovery only; no Rust ingestion implementation yet.
Checks ran from devbox on 2026-12-15. New York was a temporary test region,
not a product decision. Credentials and bearer tokens were never logged.

## Verified endpoint inventory

| Provider | Endpoint | Purpose and observed result |
| --- | --- | --- |
| OpenSky auth | `POST https://auth.opensky-network.org/auth/realms/opensky-network/protocol/openid-connect/token` | Client-credentials grant: 200, token lifetime 1,800 seconds |
| OpenSky | `GET /api/states/all?lamin=39&lomin=-76&lamax=42&lomax=-72&extended=1` | Primary regional snapshot: 200, 240 rows, each 18 fields |
| OpenSky | `GET /api/tracks/all?icao24=<observed address>&time=0` | Optional track comparison: 200, six-field waypoints |
| OpenSky | `GET /api/flights/arrival?airport=KJFK&begin=1797206400&end=1797292800` | Previous UTC day's arrivals: 200, 572 flight objects |
| OpenSky | `GET /api/flights/aircraft?icao24=<arrival aircraft>&begin=1797206400&end=1797292800` | On-demand flight summaries: 200, four flights with the same object fields as arrivals |
| ADSB.lol | `GET https://api.adsb.lol/v2/point/40.7/-74/100` | Primary snapshot, radius 100 nautical miles: 200, 248 aircraft |
| ADSB.lol | `GET /v2/hex/<observed address>` | On-demand aircraft lookup: 200, one aircraft |
| ADSB.lol | `GET /v2/registration/<observed registration>` | Optional metadata lookup: 200, one aircraft |
| ADSB.lol | `GET /v2/hex/000000` | No-match behavior: 200, empty aircraft array |
| ADSB.lol | `GET /openapi.json` | 503; automatic schema discovery is currently unavailable |
| GitHub | `GET https://api.github.com/repos/adsblol/globe_history/releases?per_page=6` | 200; production, staging, and MLAT-only releases found |

The two providers were sampled at different instants with different query shapes;
their counts do not measure relative coverage. The archive assets were enumerated,
not downloaded or parsed. Production release
`v2026.12.14-planes-readsb-prod-0` totals 3,273,071,616 bytes across split assets.

Also consume `GET /api/flights/aircraft?icao24=...&begin=...&end=...`
on demand for a selected aircraft's flight summaries. Airport departures and global
flight searches are deferred: they do not help the initial regional replay.
OpenSky's track operation heading says `/tracks`, but its working example and our
successful request use `/tracks/all`; use the tested path.

## Wire formats

### OpenSky snapshots (observed)

Envelope: `{time: integer, states: array | null}`. Each state is a positional array;
convert it into a named Rust struct at the provider boundary. Observed columns:

| Index | Field | Unit / interpretation |
| --- | --- | --- |
| 0–2 | `icao24`, `callsign`, `origin_country` | Address, padded callsign, country label |
| 3–4 | `time_position`, `last_contact` | Unix seconds; position age and contact age differ |
| 5–6 | `longitude`, `latitude` | WGS84 degrees; this order is longitude first |
| 7–8 | `baro_altitude`, `on_ground` | Meters; boolean |
| 9–11 | `velocity`, `true_track`, `vertical_rate` | m/s, degrees clockwise from north, m/s |
| 12–13 | `sensors`, `geo_altitude` | Optional receiver IDs; geometric altitude in meters |
| 14–17 | `squawk`, `spi`, `position_source`, `category` | String, boolean, source code, category code |

Many values can be null. Support 17 columns without the extended category and 18
with it; preserve/report unfamiliar trailing fields instead of shifting indices.
Never turn a missing coordinate into zero.

Observed track object keys: `icao24`, `callsign`, `startTime`, `endTime`, `path`.
Waypoints are `[time, latitude, longitude, baro_altitude, true_track, on_ground]`.
These selected waypoints are useful for comparison, not dense reference truth.

Observed flight keys: `icao24`, `callsign`, `firstSeen`, `lastSeen`,
`estDepartureAirport`, `estArrivalAirport`,
`estDepartureAirportHorizDistance`, `estDepartureAirportVertDistance`,
`estArrivalAirportHorizDistance`, `estArrivalAirportVertDistance`,
`departureAirportCandidatesCount`, `arrivalAirportCandidatesCount`.
Times are Unix seconds; airport estimates can be absent. A flight summary does not
contain a position series and inferred airport identity is not ground truth.

### ADSB.lol live snapshots (observed)

Envelope: `{ac: Aircraft[], msg: string, now: number, total: integer,
ctime: number, ptime: number}`. The tested `now` was `1797362500006`, in Unix
milliseconds. Do not apply readsb's seconds convention to this v2 envelope.
Treat cache/processing fields as provider metadata until their semantics are
verified against an available API schema.

Observed aircraft fields include:

| Fields | Handling |
| --- | --- |
| `hex`, `flight`, `r`, `t` | Address, callsign, registration, aircraft type |
| `type`, `mlat`, `tisb` | Message/position source and field provenance |
| `lat`, `lon`, `seen_pos`, `seen` | Coordinates; seconds since position/message update |
| `alt_baro`, `alt_geom` | Feet; barometric value may be the string `"ground"` |
| `gs`, `track`, `baro_rate` | Knots, degrees, feet/minute |
| `nic`, `nac_p`, `sil`, `rc`, `rssi` | Preserve available integrity and signal indicators |
| `squawk`, `category`, `emergency` | Preserve raw codes; category differs from OpenSky |

Fields may be omitted; allow unknown fields. Preserve `hex` values beginning with
`~` as non-ICAO identifiers rather than joining them to ordinary ICAO addresses.
Compute position time from `now / 1000 - seen_pos`, retaining that it is derived.
Keep `"ground"` as a separate altitude state, not zero altitude.

### ADSB.lol archive traces (documentation only)

readsb traces use an aircraft identifier, a base `timestamp`, and `trace` tuples.
Initial tuple positions represent relative seconds, latitude, longitude, altitude,
ground speed, track, flags, and vertical rate. Flags qualify stale points, legs,
and geometric versus barometric values. Preserve all remaining tuple values.
Before implementing this adapter, fetch an actual production trace, pin the
matching readsb format revision, and create representative fixtures. The live
JSON and archive tuples require separate decoders.

## Implementation sequence

1. **Provider boundary:** Rust HTTP clients using `reqwest`, async execution with
   `tokio`, and explicit `serde` DTOs. Start in one Cargo package with provider
   modules; extract crates only when interfaces justify it. Review these choices
   as Rust learning decisions rather than immediately making reusable skills.
   Build CLI commands for one snapshot per provider before a scheduler.
2. **Capture:** write compressed, immutable raw responses outside Git under
   `data/raw/<provider>/<UTC date>/`. A manifest records request parameters,
   retrieval time, provider time, status, safe quota headers, payload checksum,
   and decoder version. Never persist auth headers, token replies, or credentials.
   Write atomically; failed calls produce explicit gap events.
3. **Normalize:** produce versioned observations with provider, source address
   namespace/value, observation time, retrieval time, optional WGS84 position,
   barometric and geometric altitude separately, ground state, speed, track,
   vertical rate, source method, quality fields, and raw-payload reference.
   Internally use meters and seconds: feet × 0.3048, knots × 1852/3600,
   feet/minute × 0.3048/60. Keep source category codes separate. Model absent
   values explicitly; do not invent precision or accuracy from a quality code.
4. **Bounded paired capture:** configurable region and intervals; use a common
   bounding box for comparison, filtering ADSB.lol's covering circle locally.
   Run for 30 minutes, initially every 60 seconds, with no per-aircraft fan-out.
   Keep each provider's observations independent. Same aircraft and timestamp
   across providers are comparison candidates, not automatic duplicates.
5. **Archive import:** user-selected day and production instance, enumerate all
   parts, estimate disk budget, stream download to bounded storage, reconstruct
   the archive, and safely extract selected traces. Check paths against traversal,
   cap expanded sizes, record hashes and a resumable manifest. Do not assume a
   single aircraft can be fetched without transferring the archive. Avoid merging
   production and staging copies blindly. Store attribution with every dataset.
6. **Replay and comparison:** network-free playback using event time and stable
   ordering, keeping observation and arrival times separate. Measure stale points,
   missing positions, gaps, and cross-provider disagreements. Add artificial gaps
   to held-out observed tracks for interpolation experiments; report the limits
   of those reference observations. Supply the future UI from this same model.

## Authentication, polling, and failure policy

OpenSky uses the client-credentials token flow; cache the token and refresh before
its returned expiry. On 401 invalidate it and retry authentication once. Never
retry invalid credentials indefinitely. The observed lifetime was 1,800 seconds.
The regional request returned 3,999 remaining credits on the states budget.

Documentation currently lists 4,000 daily credits for a standard account and a
1-credit regional query up to 25 square degrees; broader queries cost more.
ADSB.lol documents 500 requests/day/IP without a key, or 1,000 with a free adhoc
key, sent as `x-api-key`. A 60-second experiment is fine for 30 minutes but costs
1,440 requests per provider per day if left running. Use a hard session/request
budget; for continuous anonymous ADSB.lol polling start at five minutes (288/day)
with room for diagnostics. Frontend refresh and interpolated frames must never
implicitly trigger provider calls.

Use actual remaining-credit and retry headers rather than treating published
quotas as constants. Honor ADSB.lol `Retry-After` and OpenSky
`X-Rate-Limit-Retry-After-Seconds`. Back off with jitter for network/5xx failures,
bound retries and elapsed time, and stop on persistent auth/configuration errors.
Do not deliberately exhaust provider quotas to test 429 handling.

Authenticated OpenSky snapshot history reaches only one hour back. Build longer
OpenSky replay history by recording snapshots; investigate separate Trino access
later if necessary. ADSB.lol archives bootstrap older replay. Track requests are
experimental and must never block ingestion. Flight summaries arrive separately
from snapshots and are supplementary metadata.

## Acceptance and remaining checks

- Offline fixtures must cover positional array lengths, nullable fields, unknown
  fields, missing coordinates, `"ground"`, non-ICAO addresses, units, timestamp
  scaling, duplicate/reordered messages, and stale positions.
- HTTP mocks must cover token expiry, one auth retry, 429 wait headers, timeouts,
  malformed responses, and bounded 5xx retry. Live checks stay opt-in and bounded.
- Repeat the 30-minute capture, replay without credentials/network, and demonstrate
  that duplicate imports do not duplicate observations. Index by provider,
  address namespace/value, event time, and payload identity; retain revisions
  instead of erasing different observations sharing an event timestamp.
- Validate a real archive trace before finalizing its schema. Recheck ADSB.lol's
  OpenAPI endpoint when available. Validate permissions/attribution and conditions
  for combined or published datasets before distribution; ADSB.lol states ODbL
  1.0. Keep provider data separable while that is evaluated.
- Region, persistent storage choice, retention budget, and UI framework remain
  open. Local raw files and normalized JSONL are sufficient for the first replay;
  choose a database after measuring access patterns.

## References

- https://openskynetwork.github.io/opensky-api/rest.html
- https://www.adsb.lol/docs/open-data/api
- https://www.adsb.lol/docs/open-data/historical
- https://github.com/adsblol/globe_history/releases
- https://github.com/wiedehopf/readsb/blob/dev/README-json.md
