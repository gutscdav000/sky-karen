# Weather radar overlay: feasibility

**Decision: GO for North America only, if the gates below pass. NO-GO for a
world overlay.** Checked and measured on 2026-12-28 (UTC). Nothing is built.

- Provider: the North American radar composite of Environment and Climate Change
  Canada (ECCC), from its free service MSC GeoMet.
- Method: our server fetches **one image of the whole region per frame**, with
  the mask of the radars that worked at that time, and shares them. The browser
  never asks for radar tiles.
- No provider found is free, worldwide, observed by radar and dependable. The one
  worldwide radar API, RainViewer, fails on dependability.
- The overlay sends no OpenSky or ADSB.lol request.

## Providers

"Radar" is a measurement of rain and snow now. Satellite estimates and weather
models are not, so they cannot stand in for it.

| Provider | Kind and area | New frame | Free, and may we relay it? | Limit | Verdict |
| --- | --- | --- | --- | --- | --- |
| [ECCC MSC GeoMet][geomet], `RADAR_1KM_RRAI` | Radar, Canada and US, 1 km | 6 min | Yes. [Licence][eccc-licence]: copy, modify, publish, distribute; credit to ECCC and NOAA, and a fixed sentence, required | [Under 86,400 requests a day][eccc-policy]; no bulk tile retrieval | **Use** |
| [NOAA MRMS][ncep], `conus_bref_qcd` | Radar, contiguous US, 1 km | 2 min | Yes. [NWS information is public domain][nws]; do not imply endorsement | No number; NWS can block heavy users | Fallback |
| [Iowa Environmental Mesonet][iem] tiles | Radar, contiguous US | 5 min | Yes. [Public domain][iem-terms], credit welcome | No number found | Fallback; tiles only add requests |
| [EUMETNET OPERA][opera] composite | Radar, Europe, 1 km | 5 min | Yes. CC BY 4.0 | Anonymous API: "low query limits"; the files are open | Later: needs processing |
| [DWD][dwd] map service | Radar, Germany, 1 km | not checked | Yes. CC BY 4.0 | None stated | Area too small |
| [RainViewer][rv] | Radar, worldwide, zoom 7 at most | 10 min | Free for "personal and educational use only"; credit required; asks us to cache | [100 requests per IP and minute][rv-change] | **No**: see below |
| [LibreWXR][libre] public server | Radar mixed with satellite and models, worldwide | 10 min | Yes. CC BY 4.0, some parts CC BY-SA | None stated; "at any time, with or without notice" | **No**: see below |
| [NASA IMERG][imerg] | Satellite estimate, worldwide | about 4 h late | not checked | not checked | No: not radar, not live |
| [OpenWeather][owm], [Open-Meteo][om] | Not examined past their price and terms pages | - | Free tiers with call limits | 1,000,000 calls a month; 10,000 calls a day | Not evaluated as radar |

Formats and access, from one test request to each service (OPERA: its file list):

| Service | Format | Projection | Browser access (CORS) | Cache header |
| --- | --- | --- | --- | --- |
| GeoMet | WMS, one PNG up to 16,384 px a side | Any, Web Mercator used | `*` | 360 s |
| NOAA MRMS | WMS, PNG | Web Mercator used | `*` | 120 s |
| Iowa Mesonet | 256 px PNG tiles | Web Mercator | `*` | 300 s |
| RainViewer | 256 px PNG tiles | Web Mercator | `*` | 2 days per frame |
| LibreWXR | Tiles, as RainViewer | Web Mercator | `*` (its frame list) | not checked |
| OPERA | HDF5 and GeoTIFF, 3.7 MB a frame | Lambert equal-area | not checked | not checked |

**Why not RainViewer.** It is the only worldwide radar API found, and it needs
no key or payment. Still:

- It limits use to "personal and educational". Its FAQ adds "small-scale
  community use". A public site is a grey area.
- In 2025 and 2026 it [removed][rv-change] satellite images, forecasts, most
  colours and zoom levels above 7. More cuts are likely.
- It says that it has no contracts with the owners of its data, and promises
  neither data nor uptime.
- 100 requests per IP and minute is under three desktop views of 35 tiles. A
  shared relay has one IP for all viewers.

**Why not LibreWXR's public server.** One person pays for it and can stop it at
any time. It fills gaps between radars with satellite and model data, so the
overlay could not say "radar". Its own server software defaults to memory limits
of 12 GB and 18 GB; our droplet has 512 MB.

**Why not OPERA now.** Each frame needs a change of projection and colours over
about 17 million cells. That does not fit the droplet. It is the natural
second region if a machine with more memory exists.

**Whose data ECCC's composite is.** The US part comes from [NOAA's MRMS
system][eccc-radar]. Section 3 of the [licence][eccc-licence] asks users to
attribute data to its originators, "including sources outside" ECCC, and gives
the example "Data Source: Environment and Climate Change Canada and (…)". It
also requires a fixed sentence in either of two cases: an originator "does not
provide a specific attribution statement", or many attributions "are not
practical". The first case applies. We found no statement for the NOAA part: the
[NWS disclaimer][nws] makes the data public domain but gives no credit text, and
[GeoMet's metadata][geomet-caps] names only the Canadian owner. So the app shows
the names of both originators **and** the fixed sentence. The credit must not
suggest that either one endorses the app.

**Sustainability of ECCC.** It is a national weather service with a written
licence and usage policy, no key, and no billing account. Its licence is
"perpetual" for data already received, but no page promises uptime. So the app
must work without it, and the provider must sit behind a port.

## What was measured

About 85 requests to GeoMet and fewer than 10 to each other service. No key,
account or project credential was used.

| Measurement | Result |
| --- | --- |
| GeoMet, whole region (140°W to 50°W, 22°N to 62°N) at 2048 × 1290 | 91 to 117 KB (2 sets of 6 frames, each over 2.5 h) |
| The same at 4096 × 2580 | 322 to 415 KB (7 frames) |
| Time to answer | 0.8 to 1.7 s; the mask 0.2 to 0.3 s |
| Radar coverage mask, 2048 × 1290 | 53 KB (6 frames over 2.5 h). It **changed** in that time: 2 different masks |
| Radar and mask in one image request | Refused: GeoMet takes one layer per request |
| Frame times of both layers in one time check | Yes, with `LAYERS_REFRESH_RATE=PT1M`: 229 KB |
| Publication delay of 3 GeoMet frames | 2 to 3 min after the frame time |
| Publication delay of 18 OPERA frames | 4.3 to 14.9 min |
| GeoMet, request for a time that it no longer has | **HTTP 200** with an XML error, not a PNG |

Limits of these numbers: one winter evening. A summer day with many storms makes
larger images. Frame rate, decode time and memory were **not** measured.

At 4096 px, one pixel is about 1.9 km at 40°N. That is enough for the globe and
for a region. On a street-level map the overlay is a blur, so it must fade out.

## Requests

Assumed: viewers with the overlay on all day, 1440 × 900 screens, 60 pans or
zooms an hour. The real number of visitors is not known. ECCC asks applications
at 86,400 requests a day or more to contact it.

| Load | Viewers | Relay, requests a day | Direct images | Direct tiles |
| --- | --- | --- | --- | --- |
| Low | 5 | 2,160 | 3,600 | 588,000 |
| Typical | 50 | 2,160 | 36,000 | 5,880,000 |
| High | 500 | 2,160 | 360,000 | 58,800,000 |

- **Relay**: 1,440 time checks, 480 images (2 sizes), 240 coverage masks (one per
  frame). That is 2.5 % of the limit, for any number of viewers. With no viewers,
  the server asks nothing. A failed request waits for the next time check; even
  one retry of every image and mask gives 2,880, or 3.3 %.
- **Direct images**: a time check, an image and a mask per frame. 120 viewers
  reach the limit.
- **Direct tiles**: 35 tiles for one view, 15 on a 390 × 844 phone, each for the
  radar and for the mask. One desktop viewer passes the limit. The figure has no
  browser cache hits, so it is an upper bound. ECCC also prohibits bulk tile
  retrieval.

## Cost

A month has 730 hours. The droplet includes [500 GiB][do-plans] of transfer, for
all its traffic; more costs [$0.01 per GiB][do-transfer]. Every figure includes
the mask of each frame, 53 KB.

| Load | Viewers | Small images | Large images | Large, cached by Cloudflare | Extra cost, large and not cached |
| --- | --- | --- | --- | --- | --- |
| Low | 5 | 6 GiB | 16 GiB | 16 GiB | $0.00 |
| Typical | 50 | 58 GiB | 159 GiB | 80 GiB | $0.00 |
| High | 500 | 580 GiB | 1,592 GiB | 80 GiB | $10.92 |

"Cached" assumes 20 Cloudflare locations that each fetch both sizes and
the mask of every frame. Counted in bytes, the hit rate is then 0 % at 5 viewers,
50 % at 50 and 95 % at 500. Small images that are not cached cost $0.80 at 500
viewers. The provider costs nothing in every row. Cloudflare [caches PNG paths by default][cf-cache], but our
deployment never caches `/api/*` (`.github/workflows/deploy-bundle.yml`), so the
images need another path or an exception. Cloudflare can also
[limit a site][cf-terms] that serves "a disproportionate percentage of pictures".

`client/tests/radar-budget.ts` computes both tables, and its test compares them
with this page.

## Architecture

```mermaid
flowchart LR
  G[MSC GeoMet] -->|"1 time check a minute; per frame 2 images and their mask"| S[Rust server: last frame in memory]
  S -->|"frame time, area, status"| B[Browser]
  S -->|"Image and mask, named by their frame time"| C[Cloudflare cache]
  C --> B
  B --> M[MapLibre image layer]
  B --> E[Globe: textured layer over the earth]
```

- **Server.** A `RadarSource` port with a GeoMet adapter, and a traced adapter
  around it. It asks only while a viewer has the overlay on, as the OpenSky poll
  does. It keeps the last good frame (about 0.6 MB) and accepts only a real PNG,
  because GeoMet reports errors with HTTP 200. It passes the bytes on unchanged.
- **Mask.** A frame is its images **and the mask of the same time**. The server
  asks for a frame only when the time check lists that time for both layers, and
  publishes it only when it has every part. If a part is missing, the last whole
  frame stays, with its own time and mask, until it is stale. So a radar that
  fails turns grey in the first frame without it, and never looks dry.
- **Names.** The frame time is in the image's path, so a name never changes its
  content and can be cached for long.
- **Map.** MapLibre's `image` source draws one Web Mercator picture under the
  labels. Panning and zooming then make no request.
- **Globe.** A layer on the earth's own triangles, like the night shading
  (`client/src/rendering/globe/night.ts`), which turns latitude into Mercator in
  the shader. Radar drawn on the ground says nothing about cloud height.
- **Size.** Phones and small devices get 2048 px (10.6 MB as a texture), others
  4096 px (42.3 MB). The mask is 2048 px for both, 10.6 MB more.
- **Event-driven delivery.** Radar does not need it: a frame comes every 6
  minutes, and the client can ask for the frame time that often. If the separate
  spike adds an event channel, it may carry the new frame time. It must never
  carry images or tiles.

## What the user sees

- A **Weather radar** switch by the day/night one, **off** at the start. Off
  means no request and no code loaded.
- A legend in mm/h with the provider's colours. The layer uses the scale for
  rain, so snow is shown as rain: the legend must say so.
- The time of the observation, always: "Radar 14:24 UTC, 6 min ago".
- The credit "Data Source: Environment and Climate Change Canada and the National
  Oceanic and Atmospheric Administration (NOAA)".
- With it, the sentence that the licence requires, word for word: "Contains
  information licenced under the Data Server End-use Licence of Environment and
  Climate Change Canada.", with a link to the licence.
- "Not for flight planning or navigation".
- The area without radar in grey, from the mask of the frame shown, so that no
  colour there does not look like dry weather. Outside the region: "No radar
  here".

| State | When | Shown |
| --- | --- | --- |
| Live | Frame at most 15 min old | The overlay and its time |
| Stale | 15 to 30 min old | Dimmed, "Radar delayed" |
| Unavailable | Older, or no frame | No overlay, "Radar unavailable" |
| Replay | The simulator, or flight history away from its live end | No overlay, "Radar is live only" |

The replay rule keeps radar of now away from aircraft of the past. GeoMet keeps
only 3 hours of frames, so it could not serve a day of history. Aircraft are
drawn about 35 s late and radar is 2 to 10 min old, so the two times never match
exactly. That is why the time is always on screen.

## Gates

Build only if every row is true. Stop, or remove the overlay, if one becomes
false.

| Gate | Threshold | Now |
| --- | --- | --- |
| Price | No fee, key with billing, or paid plan | Pass |
| Licence | Relay and caching allowed in writing; every originator credited, with the wording the licence requires | Pass, if the app shows both names and the fixed sentence above |
| Provider requests | At most 5 % of 86,400 a day, for any number of viewers | Pass by design: 2.5 % |
| Aviation requests | 0 more to OpenSky and ADSB.lol | Pass by design |
| Age of frames | 95 % at most 15 min old, over 7 days | **Open**: 3 frames seen |
| Image size | 4096 px at most 1.5 MB on a stormy day | **Open**: 415 KB in winter |
| Edge cache | Cloudflare serves at least 90 % at 500 viewers, or only small images are sent | **Open** |
| Speed | See the plan below | **Open** |
| Area | The owner accepts North America only | **Open** |

## Performance plan

Before a merge, compare the overlay off and on:

1. Add a `radar=0|1` option to `?bench=1`, with a stored frame and no network.
   Run `npm run bench -- --vary radar=0,1` on a laptop, and open the page on a
   phone.
2. Pass: the p95 frame time grows by at most 1 ms on the laptop and 2 ms on the
   phone, and dropped frames grow by at most 1 percentage point.
3. Decode a new frame off the main thread. Pass: no task over 50 ms at a frame
   change.
4. In a browser test with a stub provider: 20 pans and zooms make 0 radar
   requests; the switch off makes 0; a hidden tab makes 0.
5. In a server test: 100 viewers at once cause one provider request per item, and
   an XML answer with HTTP 200 never replaces a good frame. An image whose mask
   is missing or has another time is never published.
6. Measure the age and size of frames for 7 days, and of their masks, from a
   script outside production.

[geomet]: https://eccc-msc.github.io/open-data/en/msc-data/obs_radar/readme_radar_geomet/
[geomet-caps]: https://geo.weather.gc.ca/geomet?service=WMS&version=1.3.0&request=GetCapabilities&layer=RADAR_1KM_RRAI
[eccc-licence]: https://eccc-msc.github.io/open-data/en/licence/
[eccc-radar]: https://www.canada.ca/en/environment-climate-change/services/weather-general-tools-resources/radar-overview/about-radar.html
[eccc-policy]: https://eccc-msc.github.io/open-data/en/usage-policy/
[ncep]: https://opengeo.ncep.noaa.gov/geoserver/conus/conus_bref_qcd/ows?service=WMS&version=1.3.0&request=GetCapabilities
[nws]: https://www.weather.gov/disclaimer
[iem]: https://mesonet.agron.iastate.edu/ogc/
[iem-terms]: https://mesonet.agron.iastate.edu/disclaimer.php
[opera]: https://eumetnet.github.io/openradardata-documentation/1-ORD-API-overview/
[dwd]: https://www.dwd.de/EN/service/legal_notice/legal_notice_node.html
[rv]: https://www.rainviewer.com/api.html
[rv-change]: https://www.rainviewer.com/api/transition-faq.html
[libre]: https://librewxr.net/terms.html
[imerg]: https://gpm.nasa.gov/data/imerg
[owm]: https://openweathermap.org/price
[om]: https://open-meteo.com/en/terms
[do-plans]: https://www.digitalocean.com/pricing/droplets
[do-transfer]: https://docs.digitalocean.com/products/droplets/details/pricing/
[cf-cache]: https://developers.cloudflare.com/cache/concepts/default-cache-behavior/
[cf-terms]: https://www.cloudflare.com/service-specific-terms-application-services/
