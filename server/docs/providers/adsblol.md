# ADSB.lol

ADSB.lol is the history provider for sky-karen. OpenSky supplies live
positions; ADSB.lol supplies stored traces (about one day back through the
API) and, later, older days from its daily archive. Its free routeset
endpoint also refines the route of the one aircraft that `/api/v1/aircraft`
shows.

## Official documentation

- API overview and limits: <https://www.adsb.lol/docs/open-data/api>
- Interactive docs: <https://api.adsb.lol/docs>
- OpenAPI schema: <https://api.adsb.lol/api/openapi.json>
- Historical archive: <https://www.adsb.lol/docs/open-data/historical>
- Archive releases: <https://github.com/adsblol/globe_history> (one repository
  per year: `globe_history_2023` to `globe_history_2026`)
- Trace format: <https://github.com/wiedehopf/readsb/blob/dev/README-json.md#trace-jsons>
- Tiers and sponsor plans: <https://www.adsb.lol/sponsor>
- Privacy and license: <https://www.adsb.lol/docs/privacy-license>

The official docs remain the reference for endpoints and fields. This page
records only behavior that we observed and that the docs omit or contradict.

## Access

- Send the key as the `x-api-key` header. There is no token flow.
- Daily quota: 500 requests per IP without a key or with an anonymous key,
  1,000 with a free adhoc key, 7,200 with a feeder key.
- The quota window is a fixed 24 hours aligned to the Unix epoch, not a
  midnight reset. Over quota returns `429` with `Retry-After` in seconds.
- The client counts its own requests (`ADSB_LOL_DAILY_REQUEST_LIMIT`): when it
  was written, responses carried no remaining-quota header. They do now (see
  below), but the client does not read it yet.

## Undocumented and contradicted behavior

Observed on 2026-12-16 with an adhoc key. Base URL: `https://api.adsb.lol`.
Recheck these findings periodically: the provider can change them without
notice.

### Authentication and quota

| Behavior | Observation | Docs |
| --- | --- | --- |
| Invalid key | `401` with the body `invalid api key`. The same request with no key returned `200`. A wrong key is worse than none. | No `401` in the schema. |
| Quota headers | On 2026-12-16, none. On 2026-12-27, keyless `/v2/point` answers carried `x-ratelimit-limit`, `x-ratelimit-remaining` and `x-ratelimit-reset`. | Not described. |
| Free-tier burst windows | Sub-day windows (30 s, 1 min, 1 h) exist, but their sizes are published only for sponsor plans. On 2026-12-27, about 12 metered keyless requests within a minute returned `429`; one request per 15 s did not. | Sizes not given for free tiers. |

### Trace endpoints (`/1/trace/full/{hex}`, `/1/trace/recent/{hex}`)

| Behavior | Observation | Docs |
| --- | --- | --- |
| No date parameter | Only the stored window is available. The full trace of one aircraft spanned 16 h; another spanned about 28 h. | "Every point the aircraft reported for the day"; the window is not defined. |
| Full lags recent | The last point of the full trace was about 2.5 minutes older than the last point of the recent trace. | Not described. |
| Recent span | About 16 minutes of points. | "The most recent points only". |
| Always gzip | The body is gzip-encoded (`content-encoding: gzip`) even when the request sends `Accept-Encoding: identity`. | Says gzip, but not that it ignores the request. |
| `version` field | Arrives as the readsb build string, for example `"readsb 3.16.15 05df27d"`. | Schema: integer ADS-B version. |
| No 404 seen | `000001` and `fffffe` both returned `200` with real points. A `404` was not reproduced. | `404` when no trace exists. |
| Keyless access | Trace endpoints work without a key, counted against the per-IP quota. | Consistent. |
| Callsign location | There is no top-level callsign. It appears in the per-point "extras" object (index 8), which was present on about 25% of points. | Implied by the format. |
| Point length | Every observed point had 14 elements. Older files may have 8. | Consistent. |

### Routeset (`POST /api/0/routeset`)

Used only by `/api/v1/aircraft`, for the one selected aircraft. Never call it
for every live aircraft.

| Behavior | Observation | Docs |
| --- | --- | --- |
| Quota | The schema marks it `x-quota: free`, so it does not count against the daily quota. The client does not spend its budget on it, but still pauses after a `429`. | Not described outside the schema. |
| Response shape | The schema types the `200` answer only as `string`. The source code (`adsblol/api`, commit `3c969c8`, `utils/api_routes.py` and `utils/provider.py`) returns a JSON list with one object per callsign: `callsign`, `number`, `airline_code`, `airport_codes` (`EDDF-KJFK` or `unknown`), `_airport_codes_iata`, `_airports` (objects with `name`, `icao`, `iata`, `location`, `countryiso2`, `lat`, `lon`, `alt_feet`, `alt_meters`) and `plausible`. `_airports` leaves out airports it cannot place. | Only `string`. |
| Live answer | On 2026-12-17 at about 02:19 UTC, three requests (`DLH400`, `UAL1`, `AAL100` and an unknown callsign, keyless) all returned `201 Created` with an empty body (`content-length: 0`). The client treats an empty body as "no routes" and `/aircraft` falls back to the local route database. The same on 2026-12-27, for a batch of 100 callsigns with a local route and one of 100 without. So a batch lookup adds no route to the airport board (F-18), which makes none. Recheck later. | `200` with a body. |
| Limits | More than 100 planes, or none, returns `400`. The client refuses more than 100 before sending. | Not described. |
| Cache | ADSB.lol caches an answer for 20 minutes if plausible, 1 minute if not. sky-karen caches per callsign for 6 hours (`ROUTESET_CACHE_TTL_SECS`). | Not described. |

### Archive

| Behavior | Observation | Docs |
| --- | --- | --- |
| Publication delay | Day D appears as a release at about 03:25 UTC on day D + 1. | "Once a day". |
| Size | About 3.2 to 3.4 GB per day for prod, in two split tar parts. The 2026 repository is 2,257 GiB. | Not stated per day. |
| Preferred release | `PREFERRED_RELEASES.txt` chose staging for 2026-12-15, although staging (2.8 GB) is smaller than prod (3.4 GB). Compare sizes instead of trusting the file. | "Use prod, fall back to staging if prod looks short". |
| Range requests | Release assets answer HTTP range requests with `206`. | Not described. |
| Tar layout | The tar starts with `./` and `./acas/acas.csv.gz`. The layout of `traces/` is not yet verified against a downloaded day. | Refers to readsb. |
| Schema path | `/openapi.json` returns `503`. The schema is at `/api/openapi.json`. | The docs link only the Swagger UI. |

## License

ADSB.lol data is licensed under ODbL 1.0. Attribute ADSB.lol where its data is
displayed (`/api/v1/aircraft` lists `ADSB.lol (ODbL 1.0)` in `sources` when
the route came from routeset), and keep databases derived from it under the same license. Store
ADSB.lol data separately from OpenSky data.
