# Airport board: feasibility (F-18)

**Decision: GO**, measured on 2026-12-27 before the page was built.

**Order of the records.** Before the page, only two records existed, both in
commit `5a334ea`: the ADSB.lol limits and the empty `routeset` answers, in
[adsblol.md](../server/docs/providers/adsblol.md), and the results below, in the
commit message only. The page is commit `8690721`. This file came after the
page, in `7f82b94`: it holds the same measurements, computed again from the
saved data, with the sample sizes and the usage tests added. So no file in the
history shows the coverage, the ETA errors or the decision before the page.

## Gates

The rule was: stop before UI work if one gate fails. The thresholds were set
before the ETA errors were measured.

| Gate | Threshold | Result | Pass |
| --- | --- | --- | --- |
| Coverage | At least 50 % of observed arrivals have a route that ends here | 152 of 178 (85 %) | yes |
| Wrong destination | At most 10 % of the listed aircraft | 6 of 139 (4 %) with the direction rule; 28 of 161 (17 %) without it | only with the rule |
| ETA, last 30 min | Median error at most 5 min | 2.2 min | yes |
| ETA, 1 to 3 h before | Median error at most 15 % of the time left | 7 % (5.6 min) | yes |
| Cost | No added OpenSky credit | 0 | yes |

## Endpoints and limits

| Endpoint | Limit | Use for the board |
| --- | --- | --- |
| OpenSky `/states/all` | 1 to 4 credits by area | The world poll that already runs, nothing more |
| OpenSky `/flights/arrival` | Nightly batch | None: it is not live |
| ADSB.lol metered endpoints | 500 requests per day and IP without a key | None |
| ADSB.lol `routeset` (batch) | Free, 100 callsigns per request | None: it returned `201` with an empty body |

The `routeset` check used two batches: 100 callsigns with a local route and 100
without. It shows only that a batch lookup adds no route today. It says nothing
about coverage near an airport, which the next section measures.

## Route coverage near airports

One OpenSky world snapshot at 15:24 UTC, matched with the local route database,
with no lookup per aircraft. Of 8,037 airborne airline callsigns, 5,046 (63 %)
had a plausible route. Airline flights within 100 km of each airport:

| Airport | Flights | With a route | Airport | Flights | With a route |
| --- | --- | --- | --- | --- | --- |
| LHR | 76 | 54 % | DEN | 39 | 74 % |
| FRA | 41 | 73 % | DXB | 19 | 68 % |
| CDG | 63 | 33 % | SIN | 18 | 100 % |
| AMS | 32 | 66 % | HKG | 37 | 97 % |
| MAD | 34 | 50 % | HND | 6 | 67 % |
| ATL | 53 | 74 % | DEL | 21 | 57 % |
| JFK | 92 | 64 % | SYD | 1 | 100 % |
| ORD | 56 | 77 % | GRU | 18 | 78 % |
| LAX | 47 | 83 % | JNB | 10 | 90 % |

## Observed arrivals

ADSB.lol snapshots about every 3 minutes for 69 minutes. "Listed" aircraft had
a route that ends at the airport while they were still in the air.

| Airport | Landings seen | Route ends here | Route via here | No route | Listed, landed | Listed, did not land: route alone | With the direction rule |
| --- | --- | --- | --- | --- | --- | --- | --- |
| LHR | 43 | 38 | 0 | 5 | 34 | 0 | 0 |
| FRA | 20 | 15 | 0 | 5 | 14 | 1 | 1 |
| ATL | 38 | 35 | 0 | 3 | 36 | 25 | 3 |
| LAX | 46 | 36 | 5 | 5 | 29 | 1 | 1 |
| DXB | 31 | 28 | 0 | 3 | 20 | 1 | 1 |
| Total | 178 | 152 | 5 | 21 | 133 | 28 | 6 |

At Atlanta, most errors were round trips under one flight number (ATL → TUS →
ATL): the feed has only the first and last airport, so the outbound leg looks
inbound. The direction rule lists such a flight only while it flies toward the
airport.

## ETA against observed landings

72 landings from ADSB.lol traces: LHR 28, ATL 22, LAX 19, FRA 3. For each
airport, the model ([formula](../README.md#airport-board-when-will-it-land)) was
fitted to the other three. Errors are in minutes.

| Time to landing | Samples | Distance / speed: median | Model: median | Model: 90 % within |
| --- | --- | --- | --- | --- |
| 0 to 30 min | 389 | 5.4 | 2.2 | 7.4 |
| 30 to 60 min | 125 | 13.2 | 3.4 | 8.6 |
| 1 to 3 h | 61 | 14.6 | 5.6 | 15.1 |

| Model, median error | LHR | FRA | ATL | LAX |
| --- | --- | --- | --- | --- |
| 0 to 30 min | 2.5 | 1.9 | 2.2 | 2.1 |
| 30 to 60 min | 6.3 | 4.3 | 2.2 | 1.8 |
| 1 to 3 h | 9.9 | 5.0 | 6.5 | 2.7 |

## Added API usage

| Poll | Cost | Added by an open board |
| --- | --- | --- |
| World, while anyone watches | 4 credits per 30 s | 0: it already runs |
| Small view or selected aircraft | 1 credit per 10 s | 0: the board requests no area |
| ADSB.lol | 500 requests per day | 0: the board reads only loaded details |

The feasibility decision used this polling design. The implementation confirms it:
`client/tests/airport-board-usage.test.ts` compares the requests of a session
with and without the board, through airport switches and refreshes. A run
against the real server and stubs made 11 world polls, no area poll and no
ADSB.lol request in 57 s and 5 airport switches. The region load after an
airport selection (B-2) is unchanged, and the board does not trigger it.

## Rationale and limits

Coverage and ETA are good enough for a list that is labeled as an estimate and
says what is missing. They are not good enough for a complete arrivals board.

- The direction rule was added after the errors were seen and tested on the
  same sample. An independent sample would be stronger evidence.
- All samples come from one day. Only 2 ETA samples are more than 3 h out, and
  Frankfurt has only 3 landings in the fit.
- At CDG, one flight in three has a route, so the page shows how many nearby
  aircraft have none.
- The research used at most 36 anonymous OpenSky credits and keyless ADSB.lol
  requests, no project credential.
