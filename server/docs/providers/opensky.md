# OpenSky Network API

OpenSky Network is the primary real-time flight-tracking provider for sky-karen.

## Official documentation

- REST API: <https://openskynetwork.github.io/opensky-api/rest.html>
- API overview: <https://openskynetwork.github.io/opensky-api/>
- Historical data (Trino): <https://openskynetwork.github.io/opensky-api/trino.html>
- API client management (account page): <https://opensky-network.org/my-opensky/account>
- Terms of use: <https://opensky-network.org/about/terms-of-use>

The official docs remain the reference for endpoints, parameters, state-vector
fields, and enum values. This page records only behavior that we observed and
that the docs omit or contradict.

## Undocumented and contradicted behavior

Observed on 2026-12-15 with a standard (non-feeder) account. The access token
carried the realm role `OPENSKY_API_DEFAULT`. Base URL:
`https://opensky-network.org/api`. Recheck these findings periodically: the
provider can change them without notice.

### Credits and rate limiting

| Behavior | Observation | Docs |
| --- | --- | --- |
| Separate credit buckets | `/states/*`, `/tracks/*` and `/flights/*` each report their own `X-Rate-Limit-Remaining` balance. Spending in one bucket did not change the others. | Mention separate buckets only briefly. |
| `icao24`-filtered state queries | `/states/all?icao24=…` (no bounding box) cost **4 credits**, the same as a global query. | Do not say what an `icao24` filter costs, nor how many repeated `icao24` parameters one request may have (checked 2026-12-27). So `/api/v1/followed` uses one global query for all followed aircraft: it costs the same and also refreshes every viewer. |
| Flights endpoint cost | Every `/flights/*` call cost **30 credits**. This included a 1-hour `/flights/all` window inside a single UTC day. | The cost table suggests 4 credits for live or under-24-hour queries. |
| Tracks endpoint cost | `/tracks/all?time=0` (live track) cost **4 credits**. | Consistent with the 4-credit row in the cost table. |
| Anonymous budget | Unauthenticated requests draw on a separate per-IP budget (`X-Rate-Limit-Remaining: 399` after one call). | Document the 400-credit allowance, not that it is independent of the account. |
| Daily reset time | Not yet determined (rolling window or fixed UTC time). | Say only "daily". |

### Endpoint paths and errors

| Behavior | Observation | Docs |
| --- | --- | --- |
| Track path | `/tracks/all` works. | The section heading says `/tracks`; only the example uses `/tracks/all`. |
| State history older than 1 hour | Returns **403** with the body `Historical data more than 1 hour ago can only be retrieved with /states/own`. | Say 400 Bad Request. |
| Flights time windows | Windows are counted in **UTC-day partitions**. A rolling 48-hour `/flights/aircraft` window returned 400 with `You can only query across 2 partitions (days). Your query will naturally spill into the 3rd day.` Align windows to UTC days. | Describe the limit as "2 days". |
| `/flights/departure` window | A 6-hour window worked. | The text says the interval "must cover more than two days", which appears to be an error. |
| Invalid bearer token | 401 on data endpoints. | Document 401 only for an expired token. |
| `/states/own` with no receivers | 200 with `{"time":0,"states":null}`. | Not described. |

### Data freshness

| Behavior | Observation | Docs |
| --- | --- | --- |
| Same-day flights data | `/flights/aircraft` returned an in-progress flight (`lastSeen` ≈ now, `estArrivalAirport: null`). `/flights/arrival` and `/flights/departure` returned flights from the preceding 6 hours. `/flights/all` returned 8,228 flights for a 1-hour window that ended 1 hour earlier. | Say flights are batch-processed nightly and available only from the previous day. |
| In-progress flights | Flight objects may have null arrival fields while the aircraft is still airborne. | Not described. |

### Response format

| Behavior | Observation | Docs |
| --- | --- | --- |
| No compression | Responses are not compressed, even with `Accept-Encoding: gzip`. A global `/states/all` response was about 1.4 MB. | Not described. |
| Callsign padding | Callsigns are right-padded with spaces to 8 characters (for example `"N411EP  "`), in state vectors, tracks and flights. | Say 8 characters; padding is implied. |
| Track field name | Responses use `callsign`. | The docs spell it `calllsign`. |
| Float timestamps | Time fields are usually integers but sometimes arrive as floats: a live track returned `startTime` as `1797365725.0`. Decode every time field as a number that may have a fractional part. | Document Unix seconds as integers. |
| Extended state vectors | `extended=1` returns 18 columns. Without it, rows have 17. | Consistent. |

## Token details

- Token endpoint: `POST https://auth.opensky-network.org/auth/realms/opensky-network/protocol/openid-connect/token`
  with the `client_credentials` grant.
- The response included `expires_in: 1800`, `refresh_expires_in: 0` (no refresh
  token), `token_type: Bearer` and `scope: profile email`. Request a new token
  with the client credentials before the current one expires.
- Never log or persist access tokens, token responses, or client secrets.

## Usage terms

The API is provided for research and non-commercial use. Commercial or
for-profit use requires written permission or a licence from OpenSky Network.
Data must be attributed to The OpenSky Network (<https://opensky-network.org>)
wherever it is displayed. Confirm the current wording on the terms-of-use page;
it could not be fetched automatically.
