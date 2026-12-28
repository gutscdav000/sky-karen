# ADR: how the server delivers data to the client

**Status: proposed**, 2026-12-27, at `main` `ecd0129`. Research only. This record
authorizes no code, migration or deployment.

## Decision

**Keep HTTP polling. Do not add SSE or WebSockets now.** `/live` is already a
snapshot and delta design, and it carries almost all continuous data.

1. Keep every shipped endpoint as request/response.
2. Build F-21 as a small store read, `GET /api/v1/followed`, with 0 upstream credits.
3. Ship F-24 as `GET /api/v1/stats` with its `ETag`, as #113 does.
4. If a [threshold](#thresholds-that-reopen-this-decision) is crossed, add one
   SSE stream that says *what changed*. The data stays on the GET endpoints.

Three facts carry the decision:

- **Push saves almost no bytes.** Nearly every aircraft moves between two
  snapshots, so a world delta is as large as a full snapshot: 148.7 KiB gzipped.
- **Push saves no credits.** The governor polls OpenSky when a viewer exists,
  whatever the transport is.
- **Load is small.** The audit inferred 1 to 3 real viewers a day. Our limits
  are OpenSky credits and the 30 s source interval, not HTTP requests.

Evidence labels: **measured** (a tool or trace gave the value), **code** (read
in this repository), **documented** (provider page), **calculated** (from the
stated inputs), **assumed** (no evidence yet).

## Current design

```mermaid
flowchart LR
  OS[OpenSky /states/all] -- "overview 30 s, focus 10 s" --> G[Governor and live service]
  AL[ADSB.lol] -- "on demand, cached" --> D[Details and trace]
  G --> ST[(Aircraft store in memory)]
  ST --> EP[Epoch table and world-body cache]
  EP -- "GET /live, delta or full, ETag" --> P[LivePoller]
  D -- "GET /aircraft, /trace" --> UI
  P --> M[Motion worker] --> UI[Globe, map, cards, lists]
  P -. "X-Viewer-Id, bbox, sel: demand" .-> G
```

- One server process holds all state in memory. A restart clears it.
- Path: browser, Cloudflare, reverse proxy, server on loopback. The droplet has
  512 MB of RAM ([release.yml](../.github/workflows/release.yml)). `/api/*` is
  never cached at the edge ([deploy-bundle.yml](../.github/workflows/deploy-bundle.yml)).
- The repository has no WebSocket, SSE or `EventSource` code (code).
- A request from a returning viewer waits up to 4 s for the poll that it
  started ([live.rs](../server/src/api/live.rs)). This is a short long-poll.

## Polling facts

These are the defaults. [delivery_adr.rs](../server/tests/delivery_adr.rs)
compares this section, the credits and the shipped endpoints with the code.

| Setting | Value | Source |
| --- | --- | --- |
| Overview poll | 30 s | [governor.rs](../server/src/live/governor.rs) |
| Focus poll | 10 s | [governor.rs](../server/src/live/governor.rs) |
| Viewer idle timeout | 90 s | [governor.rs](../server/src/live/governor.rs) |
| Daily credits | 4000 | [governor.rs](../server/src/live/governor.rs) |
| Reserve credits | 400 | [governor.rs](../server/src/live/governor.rs) |
| Positions kept per aircraft | 3 | [store.rs](../server/src/live/store.rs) |
| Epochs kept for world deltas | 12 | [store.rs](../server/src/live/store.rs) |
| Aircraft retention | 600 s | [store.rs](../server/src/live/store.rs) |

The client polls at `next_poll_s`, which is the overview interval. It stops
while the tab is hidden (F-25), backs off after errors, and asks again 0.4 s
after the view leaves the loaded box ([poller.ts](../client/src/data/live/poller.ts)).

## Upstream credits

Ingestion and delivery are separate. This table is ingestion, in credits per
hour. The overview lane runs while at least one viewer is active. The focus lane
runs only while an active viewer has a focus target: a selected aircraft, or a
view small enough to cost 1 credit. All viewers share the two lanes, so the cost
does not depend on their number or on the transport.

| Tier | Overview only | Added by focus | With focus |
| --- | --- | --- | --- |
| Full | 480 | 360 | 840 |
| Reduced | 240 | 180 | 420 |
| Low | 120 | 0 | 120 |

- A session that only looks at the world, with no selection, costs the overview
  only: 480 credits per hour at Full, not 840.
- **Measured use:** about 290 credits a day, 7 % of the allowance (mean of 22 to
  26 December, from production traces, by the 27 December audit). On
  21 December it was 3,231 credits (81 %).
- **A stream can cost more credits.** An open stream is demand. If a hidden or
  forgotten tab keeps its stream, OpenSky polling continues. Today such a tab
  sends nothing, and the viewer expires.
- An `icao24` filter without a box cost 4 credits, the same as a world poll
  ([opensky.md](../server/docs/providers/opensky.md), measured 2026-12-15). The
  OpenSky page documents neither this charge nor a batch limit, and no push API.

## Feature by feature

"In `/live`" means that the feature reads data that the client already has.

| Feature | State | Data flow | Rate | Added upstream | Needs push? |
| --- | --- | --- | --- | --- | --- |
| Live map, search, card, chase (F-2 to F-7) | Shipped | `/live` | 30, 60 or 120 s | The lanes above | No: the motion model draws between samples |
| Map move, airport select (B-2) | Shipped | `/live` with a new `bbox` | On demand | 0 to 1 credit per 10 s for a small box | No: the client asks |
| Details and route | Shipped | `/aircraft/{icao24}` | On select, cached 5 min | ADSB.lol routeset, cached 6 h | No |
| Flight mode, history (F-8 to F-10, L-2) | Shipped | `/aircraft/{icao24}/trace` | On select, then 300 s | ADSB.lol, cached 5 min | No |
| F-17 nearby aircraft | Shipped | In `/live` | None | 0 | No |
| F-18 airport board | Shipped | In `/live`, world view | None | 0 ([measured](airport-board-feasibility.md)) | No |
| F-19 links, F-23 filters | Shipped | In the client | None | 0 | No |
| F-20 comet tail | Shipped | Drawn positions | None | 0 | No |
| F-22 emergency alerts | Shipped | `sq` column in `/live` | Each poll | 0 | Not now: the best push case, see below |
| F-25 pause when hidden | Shipped | Stops `/live` | None | Saves credits | A stream must close here too |
| F-26 day and night | Shipped | Calculated from UTC | None | 0 | No |
| F-24 live statistics | #113 open | `/stats`, 3.1 KiB, one value per world snapshot | After each `/live` update, while open | 0 | No: good event later |
| F-21 takeoff and landing | Planned | `gnd` column in `/live` and `/followed` | Each poll | 0 | No: 30 s samples limit it |
| F-21 follow list, out of view | Planned | `/followed`, store read | 60 to 300 s | 0 | No |
| F-11 replay a leg | Backlog | Loaded trace | None | 0 | No |
| Category rendering | Backlog | F-23 classes in the client | None | 0 | No |
| RECENT mode, last hour | Backlog | One snapshot GET, then client scrub | On demand | 0 | No |
| Weather radar | Spike | Image tiles from a provider or cache | Provider interval | No aviation request | No: never stream tiles |
| Persistence, warm start | Backlog | Server only | None | 0 | No |

**Alerts.** An emergency outside a regional `bbox` is not in that client's
`/live`. The `/stats` answer in #113 lists emergencies worldwide, so it can fill
this gap without a stream.

### F-21 follow list

The ticket asks for a shared coordinator, session leases and upstream batches.
The research of 26 December, which that ticket waits for, shows a simpler design:

- The overview lane already polls the whole world. "Out of view" is a delivery
  gap, not a data gap.
- A scheduler with aligned 5 min batches would add 48 credits per hour. That
  assumes that OpenSky accepts the whole batch in one call.
- `GET /api/v1/followed?ids=…` (1 to 5 addresses) reads the store: 0 credits.
- It registers no viewer. The `/live` registry is already the session lease,
  and the store already removes duplicates.
- `absent` means unknown. It must never create a landing event.
- The client needs this call only while a followed aircraft is outside its `bbox`.

Five minutes satisfies the ticket. Because the read is free, 60 s would detect
events sooner. The owner decides.

## Measurements

**Encoding**, `cargo run --release --example live_encode`, 2-core dev box,
synthetic aircraft, no enrichment data, one request per value:

| Response | 9,000 aircraft | 12,000 aircraft | Time, 9,000 |
| --- | --- | --- | --- |
| World full, raw | 716.0 KiB | 954.0 KiB | 21 to 24 ms, first of an epoch |
| World full, from cache, raw | 716.0 KiB | 954.0 KiB | 0.1 ms |
| World full, gzip | 148.7 KiB | 192.3 KiB | 34 to 39 ms |
| World delta, gzip | 148.7 KiB | 192.3 KiB | 38 to 40 ms |
| Europe-size box, full, gzip | 3.6 KiB | 5.0 KiB | 0.6 to 0.7 ms |
| Europe-size box, delta, gzip | 3.7 KiB | 5.0 KiB | 4 to 6 ms, builds the table |

Gzip runs again for each response, although the raw world body is cached. It is
the main CPU cost, and it is the same work for each transport.

**Production `/live`**, server traces, 22 to 27 December:

| Value | Result |
| --- | --- |
| Answers | 412 full, 34 delta, 11 `304`, 4 `400`, 3 without a status |
| Raw body, full (353 traces) | median 187 KiB, p90 1,137 KiB, maximum 1,419 KiB |
| Raw body, delta (23 traces) | median 542 KiB, p90 767 KiB, maximum 1,077 KiB |
| Activity periods (gaps under 5 min joined) | 65; median 1.6 s, p90 200 s, longest 12.6 min |
| `304` share | 11 of 464 (2 %): polls seldom find nothing new |

- 218 of the 353 full answers came less than 8 s after another answer. They are
  first loads and view changes. Push does not remove them.
- Among answers 25 to 70 s after the previous one, 30 of 44 were full. One
  cause is in the code: 3 focus polls and 1 overview poll pass in 30 s, but a
  `bbox` delta is exact for fewer than 3 epochs. The cost is small, because a
  delta is not smaller.

## Load model

Inputs: every viewer sees the world for the whole hour (worst case), 9,000
aircraft, 148.7 KiB per update, 36 ms of gzip per answer, one update per 30 s.
Low is today. The other levels are assumed: there is no forecast.

| | Low: 3 viewers | Typical: 25 | High: 250 | Stress: 1,000 |
| --- | --- | --- | --- | --- |
| Polling: requests per second | 0.1 | 0.8 | 8.3 | 33 |
| Polling: egress | 15 KiB/s | 124 KiB/s | 1.2 MiB/s | 4.8 MiB/s |
| Polling: gzip, one core | 0.4 % | 3 % | 30 % | 120 % (fails) |
| Polling: open requests | about 0 | about 0 | under 1 | 1 or more |
| SSE data, not compressed: egress | 72 KiB/s | 597 KiB/s | 5.8 MiB/s | 23 MiB/s |
| SSE data, gzip per stream: burst at each epoch | 0.1 s | 0.9 s | 9 s | 36 s |
| SSE or WebSocket: open connections | 3 | 25 | 250 | 1,000 |
| Upstream credits per hour, Full tier, no focus target | 480 | 480 | 480 | 480 |
| Upstream credits per hour, Full tier, with a focus target | 840 | 840 | 840 | 840 |

- `requests = viewers / 30`; `egress = requests × body`; `CPU = requests × 36 ms`;
  `burst = viewers × 36 ms`.
- The delivery rows assume no focus target. One viewer with a selection is
  sufficient for the higher credit row; more selections add nothing.
- One world viewer costs 17.4 MiB per hour. A box viewer costs far less.
- **The stress level fails on gzip, not on polling.** The cheap fix is to
  [cache compressed world tails](#compressed-world-cache). It needs no new transport.
- The app's compression layer skips `text/event-stream` (code, `tower-http`
  0.7.1). Cloudflare's list of compressed types does not name it (documented).
  Thus, plain SSE data uses 4.8 times the bytes of polling.
- **Requests for F-24 and F-21:** with statistics open and a 60 s follow list, a
  tab sends about 300 requests per hour instead of 120. At about 1 KiB of
  overhead each (assumed), the difference is about 1 % of a world viewer's bytes.

### Compressed world cache

One gzip body per epoch cannot serve all viewers. A `/live` body has two parts:

| Part | Depends on | Shared? |
| --- | --- | --- |
| Head | `server_time` of each request, `full`, epoch, status, tier, `next_poll_s` | No: write it for each request |
| World tail (rows, `meta`, `rm`) | Epoch, 5 s stale bucket, `since` (none for a full snapshot), and a selected aircraft that the delta would omit | Yes, between requests with the same four values |
| Box tail | The above, the `bbox`, and the exact time | No: compress it for each request; it is small |

- The four values are the key of the raw world cache today
  ([live.rs](../server/src/api/live.rs)). The compressed cache must use the same key.
- To share a compressed tail, the server writes the small head as its own
  deflate blocks and appends the cached tail blocks, in one gzip member with a
  combined checksum. This is a proposal: it is not built or measured.
- Do not freeze `server_time` to share a whole body. The client corrects its
  clock with it.
- Cost without a focus lane: 6 stale buckets in 30 s, each with one full and one
  common delta tail, is 12 compressions, or 0.4 s of CPU per 30 s (1.4 % of a
  core, calculated). It does not grow with the viewers. Focus epochs, late
  clients and omitted selections add variants. The raw cache keeps at most 32.

**Freshness.** A viewer who joins at a random time gets data 0 to 30 s after
the server has it: 15 s on average (calculated). The 4 s wait can bring the
client into phase later (inferred, not measured). The map draws about 35 s
behind real time in each case, so this delay matters only for alerts.

## Options

| | A. Polling (chosen) | B. One batch poll | C. SSE with data | D. SSE notice, then GET | E. WebSocket |
| --- | --- | --- | --- | --- | --- |
| Upstream credits | Base | Same | Same or more | Same or more | Same or more |
| Bytes | Base | About 1 % less | 4.8 times more without own compression | Base plus small events | About base, if compressed |
| Added delay | 0 to 30 s | 0 to 30 s | Under 1 s | About 1 round trip | Under 1 s |
| View change | New `bbox` | New `bbox` | New stream, or a second request | New `bbox` | Message; server keeps the view |
| Caches, `ETag`, gzip | Kept | Mixed ages in one body | Not used | Kept | Not used |
| Reconnect | Next poll | Next poll | Browser, with `Last-Event-ID` | Browser, then a GET | Own code |
| Server state | Viewer map | Viewer map | Stream per tab | Stream per tab | Stream, view and queue per tab |
| Complexity | None | Medium | High | Medium | Highest |

- **B is rejected.** `/live`, `/stats` and `/followed` change at different
  rates. One body would break the shared world cache and the `ETag`.
- **C is rejected.** It repeats the delta, box and gzip logic for each stream.
- **E is rejected.** The client sends only `bbox` and `sel`, and a GET already
  carries both. No feature needs two-way messages.
- **D is the fallback.** It adds freshness and changes no data contract.

## Operational checks

| Subject | Polling today | What a stream must add |
| --- | --- | --- |
| Session lifecycle | Viewer expires after 90 s, or 1.25 overview intervals | Close on hide and `pagehide`; the lease ends with the stream |
| Subscription duplicates | Box and `sel` per viewer; one focus lane | Same registry; never one lane per stream |
| Backpressure | One request in flight; 15 s timeout | One slot per event kind: overview, focus, `status`, `heartbeat`. A newer event replaces an unread one of the same kind only |
| Ordering | `epoch`; one chain per tab | Send waiting epochs in ascending order; the client skips one that its loaded data already includes |
| Resync | Full snapshot outside the history | A GET after each connect, first or later, when the subscription is active; no replay buffer |
| Restart | `epoch` starts at 1 again | A `boot` id, because `epoch` alone is ambiguous |
| Stale data | `status`, `tier`, row `stale` | A `status` event; silence is not health |
| Authorization | None: public data | Same; same-origin only; a limit on streams per address |
| Observability | One trace per poll | Open streams, dropped events, age at delivery |
| Load balancing | Not used: one process | A second process doubles polling, for each transport |
| Deploy | Requests finish, then exit | See below |

**Three defects would appear with a simple SSE endpoint:**

1. **Major: deploys hang.** `serve` uses graceful shutdown and waits for open
   requests ([mod.rs](../server/src/api/mod.rs)). A stream never ends, so it must
   also watch the shutdown signal.
2. **Major: quiet streams break.** Cloudflare returns `524` after 125 s without
   data from the origin ([limits](https://developers.cloudflare.com/fundamentals/reference/connection-limits/)).
   The Low tier sends one update per 120 s, and Exhausted sends none. A
   heartbeat is necessary, and the page must be able to see it.
3. **Minor: tabs can block each other.** Without HTTP/2, a browser permits
   6 connections per site ([MDN](https://developer.mozilla.org/en-US/docs/Web/API/Server-sent_events/Using_server-sent_events)).

WebSockets have the same restart problem: Cloudflare can end them when it
releases code ([WebSockets](https://developers.cloudflare.com/network/websockets/)).

**Existing risks, outside this decision:**

- `/live` has no rate limit, and the viewer map has no size limit. Forged viewer
  ids can grow the map and keep OpenSky polling active. Streams would make
  this worse. A separate ticket is advisable.
- After a restart, a client with a low `since` can get a delta or a `304`
  against another process's epochs (inferred from `changes_since`; not reproduced).
- Focus polls run each 10 s, but clients read each 30 s. Thus `/live` shows
  about 1 in 3 focus samples. The trail keeps the others. A shorter poll
  interval for that viewer would fix this without a stream. It changes the draw
  delay, so it needs its own test.

## Endpoints to retain

| Endpoint | State | Why it stays request/response |
| --- | --- | --- |
| `GET /api/v1/live` | Shipped | The view and the selection decide the answer; also the resync path |
| `GET /api/v1/aircraft/{icao24}` | Shipped | Lookup on select, cached |
| `GET /api/v1/aircraft/{icao24}/trace` | Shipped | Large, on demand, on a daily request budget |
| `GET /api/v1/status` | Shipped | Health check for deploys and people |
| `GET /api/v1/stats` | Planned (#113) | First read and fallback; `ETag` makes a repeat cheap |
| `GET /api/v1/followed` | Planned (F-21) | At most 5 rows, once per 1 to 5 min |

`POST /api/relay`, for browser spans, also stays. It is outside the contract.

## Event contract, only if approved later

`GET /api/v1/events?viewer=<id>` with `text/event-stream`. The viewer id is in
the query, because the `EventSource` constructor has no header option.

```text
retry: 5000

id: 7f3a-812
event: epoch
data: {"v":1,"boot":"7f3a","epoch":812,"lane":"overview","snapshot_time":1797432608}

event: status
data: {"v":1,"boot":"7f3a","status":"ok","tier":"full","next_poll_s":30}

event: heartbeat
data: {"v":1}
```

| Event | Sent | Client action |
| --- | --- | --- |
| `epoch` | After each ingest; the newest replaces an unread one of the same `lane` | GET `/live`, and `/stats` or `/followed` if in use, after 0 to 2 s of random delay |
| `status` | First on each connect, then on a change | Update the badge. On each connect, also read again: see below |
| `heartbeat` | Each 20 s, in each tier | Restart the 60 s silence timer. No GET: it says only that the connection works |

**Subscribe first, then read.** An ingest between a snapshot read and a later
subscription would reach neither. A world viewer would then wait for the next
overview, up to 30 s at Full and 120 s at Low. Heartbeats would hide the gap.

1. The client opens the stream before its first GET.
2. The server registers the stream's slots. Only then does it send the first
   `status`. It stores each snapshot before it publishes the epoch.
3. After the first `status` of each connect, the client sends GET `/live`, and
   `/stats` or `/followed` if in use. A GET that was already in flight does not
   count. After a reconnect, the client first waits 0 to 2 s at random.
4. The GET has `since` only if the loaded data came from the same `boot`.
   Otherwise the client asks for a full snapshot.
5. If an `epoch` event arrives while a GET is in flight, the client keeps it. It
   compares the event with that GET's answer, and reads again if the answer is older.

Thus an ingest before step 2 is in the GET's answer, and a later one sends an
event. The cost is one round trip before the first snapshot. If no `status`
arrives in 2 s, the client polls as it does today, and step 3 applies when
the stream opens.

- Events carry no aircraft and no view. A pan never changes the subscription.
- A client ignores an `epoch` with `lane: "focus"`, unless its own box is a focus
  box. Otherwise it would send 4 requests per 30 s instead of 1.
- **A focus event must never replace an unread overview event.** If focus 813
  replaced overview 812, a world viewer would ignore 813 and never read 812.
  Thus each stream has one slot per lane: 812 and 813 both arrive, in that order.
- The client compares an event with the epoch of its last `/live` answer, not
  with the last event. An ignored focus event changes nothing in the client.
- If no event of any kind arrives for 60 s, the client polls as it does today.
- **The heartbeat must be a named event with data, not a comment.** `EventSource`
  ignores comment lines and dispatches nothing for an event without data
  ([HTML standard](https://html.spec.whatwg.org/multipage/server-sent-events.html#event-stream-interpretation)).
  With comments, the page would see 120 s of silence at Low and poll while the
  stream is healthy. The client must listen for `heartbeat` by name.
- `stats` can later send its whole value, because it is small and immutable.
- Takeoff, landing and emergency events stay in the client. The server would
  need per-user state to send them once.

```mermaid
sequenceDiagram
  participant T as Visible tab
  participant S as Server
  participant O as OpenSky
  T->>S: GET /events (later option)
  Note over S: Register the stream's slots
  S-->>T: event: status, boot 7f3a
  T->>S: GET /live (bbox, sel)
  S->>O: Overview poll
  O-->>S: Snapshot, epoch 812
  S-->>T: Full snapshot
  S-->>T: event: epoch 812, lane overview (already loaded: no GET)
  S->>O: Overview poll
  O-->>S: Snapshot, epoch 813
  S-->>T: event: epoch 813, lane overview
  T->>S: GET /live?since=812
  S-->>T: Delta
  Note over T,S: Stream lost: the tab polls each next_poll_s, as today
```

## Thresholds that reopen this decision

| Signal | Threshold | First response |
| --- | --- | --- |
| World viewers at the same time | More than 100 for 10 min (12 % of a core for gzip) | [Cache compressed world tails](#compressed-world-cache). Not a stream |
| An approved feature needs fast alerts | Under 5 s from ingest to screen, and its source interval is 10 s or less | Option D |
| Polls that find nothing new | `304` is 50 % or more of the scheduled polls for a week | Longer interval, then option D |
| Continuous endpoints per tab | 4 or more, or over 600 scheduled requests per hour | Option D: one stream replaces the timers |
| OpenSky or a new source offers push | The source interval goes under 5 s | Option D; examine C again |
| The client must send continuous input | Any approved feature, for example shared sessions | Examine E |
| More than one server process | Any | Decide on shared ingestion first; it needs its own approval |

The numbers are judgments from the load model, not measured limits. The query
for the first and third is `{ name = "GET /api/v1/live" }` in Tempo, by status
and `live.full`.

## Migration sequence

Each step is a separate ticket and needs approval. Stop after any step.

| Step | Change | Compatibility | Main tests |
| --- | --- | --- | --- |
| 0 | None: this record | — | `delivery_adr.rs` |
| 1 | F-24 `/stats` (#113) | New endpoint | Equal upstream polls with and without it (in #113) |
| 2 | F-21 `/followed`, store read | New endpoint | Equal upstream polls; no viewer registered; 0, 6 and repeated ids give `400`; `absent` creates no event; paused while hidden |
| 3 | If the first threshold is crossed: [cached gzip tails](#compressed-world-cache) | None visible | Below |
| 4 | If the alert threshold is crossed: `/events` behind a flag | Polling stays the default and the fallback | Below |
| 5 | Enable for a part of sessions, compare, then decide | Remove the flag to return | Credits, delay and errors against polling |

Tests for step 3: each decoded body equals the uncompressed one, for a full
snapshot and a delta, in a real browser too; two requests with the same key, also
at the same time, cause one compression; a different epoch, stale bucket, `since`
or omitted selection never gets another variant's bytes; two requests that share
a tail have their own `server_time`; a client without gzip gets the raw body.

Tests for step 4, connect order: the client sends no first GET before the first
`status`; an overview ingested before the subscription, between the subscription and
the GET, or while the GET is in flight reaches a world viewer without a wait for
the next overview; the same holds for a reconnect; a GET in flight at connect
causes a second GET; a stream that opens late, after polling started, causes a GET.

Other tests for step 4: shutdown ends with streams open; a client
on a quiet Low stream, with 120 s between updates and no `status` change, gets
heartbeats and never starts to poll; the same at Exhausted, with no updates; a
stream without heartbeats starts to poll after 60 s; a
slow reader gets only the newest epoch of each lane; an unread overview event
survives many focus events, and a world viewer then sends its GET; a new
or unknown `boot` gives a full snapshot;
hide closes the stream and the viewer expires; a lost stream returns to polling;
upstream polls equal those of a polling session; one real run through Cloudflare
that proves events are not buffered.

| Step | Server | Client | New operating work |
| --- | --- | --- | --- |
| 1 and 2 | One handler each | One loader or timer each | None |
| 3 | A tail cache by variant, gzip assembly, `Accept-Encoding` choice | None | None |
| 4 | Stream handler, fan-out, limits, shutdown, trace adapter | Stream port, fallback, random delay, trace adapter | Stream count, proxy checks, deploy checks |

No step needs Redis, a database, a second process or a paid plan.

## Measurement gaps

- **Concurrency is not recorded.** The viewer counts come from networks in
  traces. The number of simultaneous viewers is unknown.
- **The production sample is small:** 6 days. The trace search returned 376
  bodies; the metric query counted 446 `200` answers. We did not find the reason.
- **No compressed size from production.** Spans record the raw size. Synthetic
  rows share altitudes and have no metadata, so real gzip bodies are larger.
- **The CPU values are from the dev box,** not from the droplet.
- **No stream was built.** Memory per connection, Cloudflare buffering and proxy
  behavior are not measured. Test them before step 4.
- **The poll phase delay is calculated.** An `age at receipt` span field would
  measure it.
- **The world-body cache hit rate is not recorded.**
- We do not know how often a followed aircraft is absent from the store.

## Assumptions that would change the answer

- The server stays one process with one OpenSky account.
- Alerts can be late by one poll interval. F-21 and F-22 accept this now.
- OpenSky keeps a 5 s resolution and the present credit rules.
