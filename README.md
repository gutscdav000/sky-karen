# Sky Karen

Live air traffic on a 3D globe. Zoom in for a street map. Pick a plane to replay its day.

![OpenSky feeds a Rust server, which feeds the browser](assets/readme/architecture.svg)

```sh
cd client && npm ci && npm run dev   # open /?source=mock-live, no server needed
just server serve                    # real data: OpenSky credentials in server/.env, then ?source=live
```

## Server: spend credits only on what is watched

![Credit tiers: the poll rate halves, then quarters, as credits run out](assets/readme/tiers.svg)

`/live` sends only what changed since your last `epoch`, or `304`.

At most 100 sessions are active at once (`LIVE_MAX_SESSIONS`). A session is one visible browser tab, named by a random `X-Viewer-Id`:

| Event | Effect |
|---|---|
| First `/live`, `/aircraft` or `/trace` request | Takes a slot, or gets `503 at_capacity` with `Retry-After: 15`. Two requests cannot take the last slot together. |
| Any later such request (a page polls every 30 s at the full rate) | Renews the lease. A full server never turns away an active session. |
| The tab hides, closes or leaves the page | `DELETE /api/v1/session` frees the slot. The tab takes a new one, under a new id, when it is shown again. A request of the old id that arrives late gets `409 session_released` and no slot (the server remembers released ids for 10 minutes, at most 10,000). |
| No request for the lease time (crash, lost network, or a tab so busy that the browser killed it before it could release) | The slot is freed: 90 s (`LIVE_IDLE_TIMEOUT_SECS`), or 1.25 × the global poll interval if that is longer. When polling speeds up, a lease already granted does not get shorter. |

There is no login, so the server counts tabs, not people: two visible tabs take two slots, and made-up ids can take more. A client that sends no id is known by a keyed hash of its address and `User-Agent`, so such clients can share a slot.

Tracing is off by default; `OTEL_TRACES_EXPORTER=otlp` exports spans to Grafana Tempo, and `?trace=1` adds the browser's spans to the same traces. See [docs/opentelemetry.md](docs/opentelemetry.md).

Reports implying an impossible speed are dropped. Distance is the haversine, $R = 6\,371\,008.8$ m, the IUGG mean radius; the client uses the same $R$. It gives the shortest path between two points over the Earth's surface, the great-circle distance, and stays accurate even for points a few metres apart:

```math
h=\sin^2\tfrac{\Delta\varphi}{2}+\cos\varphi_1\cos\varphi_2\sin^2\tfrac{\Delta\lambda}{2},\qquad d=2R\arcsin\sqrt h
```

A route is plausible if the plane is near one of its legs $a \to b$:

```math
\hat n=\frac{a\times b}{\lvert a\times b\rvert},\qquad d=R\,\lvert\arcsin(p\cdot\hat n)\rvert
```

Past either end, use the distance to that airport.

## Client: draw the past, smoothly

![Between reports a curve, after the last one dead reckoning, then a fade](assets/readme/motion-timeline.svg)

```math
\tau = t_\text{server} - D,\qquad D = \text{next\_poll\_s} + 5\ \text{s}
```

Server time is the client clock plus an offset, smoothed over each response's `server_time`.

Positions are unit vectors, $z$ through the north pole. Ground speed $g$ and track $\theta$ give a velocity:

```math
\mathbf p=(\cos\varphi\cos\lambda,\ \cos\varphi\sin\lambda,\ \sin\varphi),\qquad \mathbf e=\frac{\hat z\times\mathbf p}{\lvert\hat z\times\mathbf p\rvert},\qquad \mathbf n=\mathbf p\times\mathbf e,\qquad \mathbf v=g\,(\mathbf e\sin\theta+\mathbf n\cos\theta)
```

### Between two reports

![Flatten both reports onto a plane, draw a Hermite curve, lift it back](assets/readme/hermite.svg)

A cubic Hermite curve passes through both reports and leaves and arrives along each report's velocity, so turns look like turns. Curves are simplest on flat paper, so both reports are first laid onto a plane touching the Earth halfway between them, then the drawn point is laid back onto the sphere. Over the few kilometres between reports, this flattening moves nothing by a visible amount.

Flatten around $\mathbf c = \text{normalize}(\mathbf p_0 + \mathbf p_1)$. $\mathbf s$ is the sideways offset from $\mathbf c$, $\rho$ the true surface distance, and $(x, y)$ that distance split into metres east and north:

```math
\mathbf s=\mathbf p-(\mathbf p\cdot\mathbf c)\,\mathbf c,\qquad \rho=R\,\mathrm{atan2}(\lvert\mathbf s\rvert,\ \mathbf p\cdot\mathbf c),\qquad (x,y)=\frac{\rho}{\lvert\mathbf s\rvert}\,(\mathbf s\cdot\mathbf e,\ \mathbf s\cdot\mathbf n)
```

Curve, with $h = t_1 - t_0$ and $u = (\tau - t_0)/h$ running from 0 to 1. The four weights blend the two positions and two velocities: at $u = 0$ only $\mathbf P_0$ and $\mathbf v_0$ count, at $u = 1$ only $\mathbf P_1$ and $\mathbf v_1$:

```math
\mathbf P(u)=(2u^3-3u^2+1)\,\mathbf P_0+(u^3-2u^2+u)\,h\mathbf v_0+(-2u^3+3u^2)\,\mathbf P_1+(u^3-u^2)\,h\mathbf v_1
```

Lift back: walk $\rho$ metres from $\mathbf c$ in the direction of $(x, y)$, which is an angle $\alpha$ around the sphere:

```math
\alpha=\frac{\sqrt{x^2+y^2}}{R},\qquad \mathbf p=\mathbf c\cos\alpha+\frac{x\,\mathbf e+y\,\mathbf n}{\sqrt{x^2+y^2}}\sin\alpha
```

### After the last report

Follow the great circle for up to 60 s:

```math
\hat{\mathbf u}=\text{normalize}\big(\mathbf v-(\mathbf v\cdot\mathbf p)\,\mathbf p\big),\qquad \alpha=\frac{\lvert\mathbf v\rvert\,\Delta t}{R},\qquad \mathbf p(\Delta t)=\mathbf p\cos\alpha+\hat{\mathbf u}\sin\alpha
```

Gaps over 180 s use it too, with the mean velocity. Then hold and fade: $\text{opacity} = 1 - \text{clamp}_{[0,1]}\big((\text{age} - 60)/60\big)$.

### Altitude

![The altitude curve never overshoots a report](assets/readme/altitude.svg)

Altitude has its own curve, the same Hermite in one dimension, because the feed reports vertical rate apart from ground speed. Each end slope $m$ starts halfway between the reported vertical rate $v_z$ and the mean climb $s$ between the two reports. A slope pointing the wrong way becomes 0, and none may exceed three times the mean climb. These Fritsch–Carlson limits keep the curve between the two reported altitudes:

```math
m = \tfrac12 v_z + \tfrac12 s,\qquad m \leftarrow \begin{cases}0 & \text{if } \mathrm{sign}\,m \ne \mathrm{sign}\,s\\ \mathrm{sign}(s)\,\min(\lvert m\rvert,\ 3\lvert s\rvert) & \text{otherwise}\end{cases}
```

### When a new report disagrees

The jump $\Delta$ decays: $\mathbf p_\text{drawn}=\text{normalize}\big(\mathbf p+\Delta\,e^{-(\tau-\tau_0)/1.5\,\text{s}}\big)$. Over 20 km, the old and new positions cross-fade in 0.4 s.

### Airport board: when will it land?

The ETA of an inbound aircraft, at great-circle distance $d$ from the airport and ground speed $g$, is the direct flight plus a delay for slowing down and for the approach path:

```math
t = \frac{d}{g} + 12\,\text{min}\cdot\frac{\min(d,\ 120\,\text{km})}{120\,\text{km}}
```

Farther out than 300 km, a climbing aircraft counts as flying at 200 m/s or more. The two constants are a fit to 72 landings at Atlanta, Frankfurt, Heathrow and Los Angeles. When we fitted them without the airport under test, the median error was 2.2 min in the last 30 min before landing and 5.6 min from 1 to 3 h before. Heathrow is worse: 9.9 min from 1 to 3 h. Before the page was built, we measured route coverage, ETA error and API usage, and decided to go ahead: [docs/airport-board-feasibility.md](docs/airport-board-feasibility.md).

## On the globe

![Placing a jet, and which map you see at each camera distance](assets/readme/globe.svg)

three.js puts $y$ through the north pole. The globe has radius 1. Altitude $h$ is in feet, drawn 60× taller. A live aircraft's motion vector $\mathbf p$ only swaps axes, with no trigonometry; $20\,902\,260$ ft is $R$:

```math
\mathbf P=(p_x,\ p_z,\ -p_y)\Big(1+\frac{60\,h}{20\,902\,260}\Big)=(\cos\varphi\cos\lambda,\ \sin\varphi,\ -\cos\varphi\sin\lambda)\Big(1+\frac{60\,h}{20\,902\,260}\Big)
```

Nose direction, with $\mathbf e=\text{normalize}(P_z,\ 0,\ -P_x)=(-\sin\lambda,0,-\cos\lambda)$ (at a pole $(0,0,-1)$) and $\mathbf n=\hat{\mathbf P}\times\mathbf e$: $\mathbf d=\mathbf n\cos\theta+\mathbf e\sin\theta$.

Camera at distance $r$ and tilt $t$ above $\hat{\mathbf P}$: $\mathbf C=\hat{\mathbf P}(1+r\cos t)-\mathbf n\,r\sin t$.

The map takes over at $r \le d_R$. Its zoom matches the globe's scale, with $f$ the focal length in pixels:

```math
d_R=\text{clamp}\Big(\frac{2\pi f}{8192},\ 0.42,\ 0.95\Big),\qquad z=\log_2\frac{2\pi f\cos\varphi}{512\,r}
```

Globe textures are equirectangular: $u = (\lambda + 180°)/360°$, $v = (90° - \varphi)/180°$.

The Sun is overhead at $(\varphi_s, \lambda_s)$, with $n$ the days since 2000-01-01 12:00 UTC:

```math
\begin{aligned}g&=357.528°+0.9856003°\,n,\qquad \varepsilon=23.439°-0.0000004°\,n\\ \ell&=280.46°+0.9856474°\,n+1.915°\sin g+0.02°\sin 2g\\ \varphi_s&=\arcsin(\sin\varepsilon\sin\ell),\qquad \lambda_s=\text{atan2}(\cos\varepsilon\sin\ell,\ \cos\ell)-(280.46062°+360.98564737°\,n)\end{aligned}
```

Controls and live behaviour: [client/README.md](client/README.md).

## Deploy

Production runs on one small DigitalOcean droplet. The `Release bundle` workflow builds the server, the client (live by default; `?source=sim` for the simulator) and the enrichment data into one tarball. The `Deploy` workflow installs each bundle from `main` with the secrets in `server/.env.prd.enc`, using the playbook in `aipathway-infra`. `Deploy version` installs another bundle: `gh workflow run deploy-version.yml -f commit=<sha on main>` (or `-f run_id=<id>`) rolls back, and `-f pr=<number>` tests a pull request on production before it merges. A pull request must be open, come from this repository (no forks) and contain all of `main` (merge `main` into it first); the next push to `main` deploys `main` again. `just sky-karen-deploy` there still deploys by hand. Health: `GET /api/v1/status`. Its `sessions` object holds the `limit`, the `active` sessions now, and the totals `admitted`, `released`, `expired` and `rejected` since the server started; it names no session.

The session limit lives in the memory of the one server process. A restart empties it, and open pages take slots again at their next poll. Before a second instance serves traffic, move the sessions to a shared store: otherwise each instance admits its own 100.
