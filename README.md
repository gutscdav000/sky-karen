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

### Request limits

Every `/api/v1` request takes a token from each bucket that applies; an empty bucket means `429 rate_limited` with `Retry-After`, before any handler or provider call. Tokens come back at a steady rate. A *lookup* is an aircraft's details or history, the only requests that can reach ADSB.lol.

| Bucket | Per minute | Burst | Variable (`<per minute>:<burst>`) |
|---|---|---|---|
| One client, all requests | 300 | 120 | `RATE_LIMIT_CLIENT` |
| One client, lookups | 60 | 60 | `RATE_LIMIT_CLIENT_LOOKUPS` |
| All clients, without `/status` | 3000 | 600 | `RATE_LIMIT_TOTAL` |
| All clients, lookups | 600 | 300 | `RATE_LIMIT_TOTAL_LOOKUPS` |

What normal use needs: an open page polls 2 times a minute, or 12 at the shortest interval; a camera move costs 1 request, a selection 1 and 2 lookups. A person who moves every second and selects every 2 s, 5 people selecting behind one address, and 40 pages behind one address that wake at the same moment all stay within the limits (`normal_use_stays_within_the_default_limits`). About 100 such pages waking at once do not: some wait and retry. One client can use a tenth of the total rate.

- **A client is an address**, IPv6 cut to its `/64`. Forwarded headers count only from the proxy on this machine, and `CF-Connecting-IP` only behind a Cloudflare address ([`client_ip.rs`](server/src/api/client_ip.rs) lists the ranges). `X-Viewer-Id` does not count: the page chooses it.
- **Memory**: at most `RATE_LIMIT_MAX_CLIENTS` (4096) addresses; one whose buckets are full again is dropped. The state is in the process, and production runs one.
- **Metrics**: `rate_limit` in `/api/v1/status` counts allowed and throttled requests, tracked clients and evictions, and names no client. If `throttled_client` grows in normal use, raise the client limits; if `throttled_total` grows, look for a flood first.

These limits do not pace OpenSky: the credit governor does, however many requests arrive.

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

Production runs on one small DigitalOcean droplet. The `Release bundle` workflow builds the server, the client (live by default; `?source=sim` for the simulator) and the enrichment data into one tarball. The `Deploy` workflow installs each bundle from `main` with the secrets in `server/.env.prd.enc`, using the playbook in `aipathway-infra`. `Deploy version` installs another bundle: `gh workflow run deploy-version.yml -f commit=<sha on main>` (or `-f run_id=<id>`) rolls back, and `-f pr=<number>` tests a pull request on production before it merges. A pull request must be open, come from this repository (no forks) and contain all of `main` (merge `main` into it first); the next push to `main` deploys `main` again. `just sky-karen-deploy` there still deploys by hand. Health: `GET /api/v1/status`.
