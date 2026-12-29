# Comet tail and history line: why they diverge (spike)

**Recommendation: fix it, in the client (options B, C and D below).** Do not
accept the limitation. The error reaches kilometres, and the fix needs no
request, no server change and no new provider. This spike changes no production
code; the owner decides whether to build the fix.

The report: JIA5457 (a87199) near Charlotte, 2026-12-26 about 21:12 UTC, 284 kt.
The short cyan tail and the longer path behind it did not join.

## Root cause

The straight part of the longer path is not recorded history. The app draws it
from the end of an old history answer to the live aircraft. If the aircraft
turns after that answer, the straight line cuts the corner and the tail shows
the turn.

| Line on the map | Code | Source of its positions |
| --- | --- | --- |
| Flown leg, coloured by altitude | `RoutePlan.flown` | ADSB.lol, then the server's trail of OpenSky samples |
| **Join, solid cyan, dim** | `RouteSegments.behind` | **None: a great circle between two points** |
| Comet tail, solid cyan, fading | `CometTail` | OpenSky samples through the motion model, as drawn |
| Route ahead, dashed cyan | `RouteSegments.ahead` | The destination airport, not flown |

1. Live mode requests the trace once per selection and never refreshes it. It
   can also reuse an answer up to 5 minutes old (`route-line/selection.ts`).
2. `routeSegments` (`route-line/route.ts`) extends the join to the aircraft
   every frame, so the join grows while the aircraft stays selected.
3. The join has the colour of the tail and is solid, so it looks flown.

The mismatch occurs with one position source. It is first a drawing defect, not
a disagreement between providers.

## Reproduction and measured mismatch

[`tail-divergence.ts`](../client/tests/tail-divergence.ts) sends a synthetic
flight, whose true path is known, through the app's own `MotionModel`,
`CometTail`, `routePlan` and `routeSegments`. The flight is level at 146 m/s. It
turns 60° at 1.5°/s and the turn ends 10 s before the measurement. "Tail to
line" is the largest distance from a tail point to the line behind the aircraft.
[`tail-divergence.test.ts`](../client/tests/tail-divergence.test.ts) checks this
table. Run it from `client/`: `npx vitest run tests/tail-divergence.test.ts`.

| Case, reports every 10 s | Tail to line | Tail to true path |
| --- | ---: | ---: |
| Straight, answer 300 s old | 14 m | 1 m |
| Turn, answer just arrived | 107 m | 1 m |
| Turn, answer 60 s old | 337 m | 1 m |
| Turn, answer 120 s old | 2,277 m | 1 m |
| **Turn, answer 240 s old** | **3,290 m** | 1 m |
| Turn, answer 300 s old | 3,458 m | 1 m |
| Turn, answer just arrived, no reports for 60 s | 3,174 m | 565 m |

At equal times, the tail and the line of the 240 s case are 3,422 m apart.

Smaller causes, each alone:

- **Thinned history.** The server keeps a point each 60 s or 5° of turn, and the
  client joins them with straight lines. The tail follows a curve. In the turn
  this gives 107 m with reports every 10 s and 288 m with reports every 30 s.
- **Draw delay.** The aircraft is drawn 35 s late, but the answer has newer
  points. The flown line can end 30 s (4.4 km) ahead of the aircraft, and the
  join then doubles back.
- **Missed reports.** The motion model predicts through the gap and the tail
  keeps the prediction. In the last row, the tail is 565 m off the true path and
  the history line is wrong too. **Neither line is ground truth.**
- **Provider clocks.** An assumed difference of 1 s or 5 s moves points 146 m or
  730 m along a straight track, and less than 1 m sideways.

Ruled out from the code: projection (all lines use the same one in each view),
altitude rule (feed and trace both prefer geometric altitude) and identity (all
lines use the ICAO 24-bit address).

## Remaining uncertainty

- No data of the reported flight was captured, and no upstream request was made
  to get any. The screenshot fits this cause, but it does not prove it.
- The answer in the screenshot could also have ended early because the server
  had no trail for the aircraft. The app would draw the same join.
- The real position and clock difference between ADSB.lol and OpenSky is not
  measured. It needs both sources captured for one flight.
- The synthetic flight is level, so the altitude mismatch is not measured. Its
  speed, turn and gap are examples, not limits.

## Options

No option adds an OpenSky credit. Only E adds an upstream request.

| | Option | Gain | Cost or risk | Verdict |
| --- | --- | --- | --- | --- |
| A | Accept and document it | No work | Kilometre errors still look like a flown path | No |
| B | Draw the join dashed, in a colour that no other route line uses | Shows that this part is not recorded. Smallest change | The line is still in the wrong place | **Yes, first** |
| C | Hide history newer than the drawn time | No line ahead of the aircraft, no doubling back | Cuts the flown line each frame, or in steps | **Yes** |
| D | Record the drawn positions from the answer's arrival, and draw them in place of the join | Removes the kilometre error while the aircraft stays selected | New client state with a memory limit; predicted parts can be wrong | **Yes** |
| E | Request the trace on a timer | A shorter join | Spends the ADSB.lol daily budget and changes history behaviour; the join still grows between requests | No |
| F | Fit a smooth curve through the gap | Looks continuous | Invents a path | No |
| G | Keep more points in the server's trail | At most the 107 to 288 m above | More server memory; the join stays | No |

B alone is honest but leaves the error. D alone still has gaps to mark. So the
recommendation is B, C and D in one client change. If the owner wants the
smallest change only, do B and accept the wrong position of the dashed line.

## Rules for the fix

- **Overlap.** Draw history up to the start of the recording, then the
  recording. Do not draw both for the same time.
- **Join.** Never draw a solid join between the history and the recording, at any
  distance. Draw it in the dashed style of option B, or leave a break if it is
  too short to show a dash. Where the two lines meet, their positions have the
  same time. A distance between them is a disagreement, not a movement. In this
  turn it is at most 106 m with reports every 10 s, and 289 m with reports every
  30 s. No distance limit makes such a join a recorded path.
- **Do not hide a difference.** Do not move either line to make them meet.
- **Prediction.** Keep the motion phase of each recorded point, and draw
  predicted parts dashed.
- **Reselection.** An old answer that is reused leaves a real gap. Keep it dashed.
- **Memory.** Thin the recording, for example to a point each 5 s and in turns.

## Regression tests for the fix

1. Turn round the test "a turn after the snapshot": tail to line stays below 300 m
   for answers 0, 60, 120, 240 and 300 s old.
2. No drawn history point is newer than the drawn time.
3. A reselection with an answer 4 minutes old gives a dashed gap, and no solid
   line crosses it.
4. Missed reports in a turn: the predicted part is marked as predicted, and no
   solid line crosses it.
5. History moved sideways by 10 m, 50 m, 150 m and 5 km gives no solid join, also
   without a time gap. The join is dashed or a break, and neither line moves.
   The reproduction already has this input (`historyOffsetM`).
6. One selection makes the same requests as today: one `/trace` and no added
   `/live`.
7. A `mock-live` browser check with a turn after the trace arrives.
