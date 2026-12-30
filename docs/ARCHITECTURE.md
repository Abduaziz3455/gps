# TBB Dispatcher v2: architecture

Status: 5 Nov 2026. Replaces the single-file dashboard (`fleet-dashboard.html`) with a server-backed
application that joins the **GPS fleet** (GoGPS, `baku.gps.az`) with the **gate cameras** (Hikvision NVR
with two ANPR cameras at the plant's entry and exit). Everything lives in this repository, including the Telegram
bot, which used to be a separate Python program (`tbb_car_notifier`, section 7b).

## 1. Why a rewrite

| v1 | Problem | v2 |
|---|---|---|
| The browser logged in to GoGPS with the account's password, which `server.js` wrote into the HTML | **Anyone who opened tbb-gps.uz could read the GPS password** (view source). No users, no roles | The GPS password stays on the server. People log in with their own account and a role (owner / dispatcher) |
| Every open tab polled GoGPS itself (1 request/s limit shared by all tabs) | 3 dispatchers = 3× the load; reports stalled behind live polling | One server-side poller; browsers get updates over a live stream (SSE) |
| No database: history only from GoGPS reports on demand | No analytics, no trends, no trip counts | SQLite: position samples, gate events, yard visits, daily per-vehicle totals, alerts |
| No camera data | — | Gate events read from the NVR: plate, photos, GPS check, live yard board |
| No notifications | — | Web Push (browser / installed app on the phone) on entry and exit, plus alert rules |
| GPS `state` 0/1 treated as "moving" | Vehicles without signal since October showed as *harakatda* (moving) | Status mapping checked against live data (section 5) |
| Report ranges computed in UTC+4 (Baku) | "Today" was shifted by an hour in Tashkent | All day boundaries in Asia/Tashkent (UTC+5) |

The v1 file is kept in git history (commit `7724957` matches what runs on the site today).

## 2. System overview

```
 plant                                    tbb-gps.uz (5.182.26.55)                             people
 ┌──────────────────┐  ISAPI (digest)    ┌───────────────────────────────────────────────┐
 │ Hikvision NVR    │◄───────────────────│ camera pipeline                               │
 │  ANPR-1  entry   │  event stream,     │  NVR events + 60 s poll → plate rules →       │
 │  ANPR-2  exit    │  capture search,   │  in/out tracker → GPS match/confirm → photos  │   HTTPS (nginx)
 │  Yo'l-1/Yo'l-2   │  images, snapshots │                                               │◄──────────────► browsers,
 └──────────────────┘                    │ GPS poller  ──► baku.gps.az (1 req/s queue)   │   SSE live      phones (PWA)
                                         │  positions every 10 s → yard geofence visits  │   Web Push
                                         │ rollups: daily per-vehicle totals             │
                                         │ alert rules → Web Push + live stream          │
                                         │ SQLite data/dispatcher.db, photos data/photos │
                                         └───────────────────────────────────────────────┘
```

One Node 22 process, no build step. Dependencies: `web-push` (VAPID + payload encryption), `leaflet` and `maplibre-gl`
(the map, served locally, no CDN), `pmtiles` (reads the map file) and `sharp` (shrinks camera photos 2560 → 1280 px, ~1.2 MB → ~0.2 MB). SQLite is
Node's built-in `node:sqlite`.

### Two independent signals for the gate, cross-checked

1. **Cameras**: the ANPR camera reads the plate; the camera decides the direction (ANPR-1 = in, ANPR-2 = out). Our own reader also reads rear plates: when both cameras read one vehicle, the one that saw it coming decides, and a vehicle seen from behind on ANPR-2 is going in (docs/plate-recognition-plan.md, section 11).
   The tracker rules are ported 1:1 from the notifier, where they were verified on 264 captures:
   misread correction, repeat window (20 min), same-pass window (60 s), gap flags, time inside.
2. **GPS geofence**: the server polls every vehicle every 10 s, so it sees each vehicle enter and leave a
   circle around the yard (default centre 41.2655, 69.3418, radius 150 m, from parked trucks' positions on
   3 Nov). These yard visits are stored on their own.

Combining them (each gate event is resolved 90 s after the capture, when GPS has caught up):

| Case | Resolution |
|---|---|
| Plate read, vehicle in the fleet | **Confirmed** when GPS shows it crossing the yard boundary within the window; **vetoed** when an exit capture is followed by the truck still parked in the yard 5 min later (trucks shuffling in the queue in front of the camera — seen on 12 Oct) |
| Plate read, plate differs from the GPS name | Matched by vehicle settings (owner sets the real plate), by "same digits and letters" (GPS has `10 870 HAD` for plate `10870HDA`), or learned from 3 consistent GPS departures, as in the notifier |
| No plate read at the exit | The one fleet vehicle that left the yard circle within −45…+90 s of the capture |
| Not a fleet vehicle | Kept as an **outside vehicle** (cement suppliers, visitors) with camera details only |

### What the server reads from the NVR

| Call | When |
|---|---|
| `GET /ISAPI/Event/notification/alertStream` | always connected; an ANPR event triggers a capture search on that camera |
| `POST /ISAPI/ContentMgmt/search` | on events, every 60 s as fallback, at start-up (catch-up), once for history (`CAMERA_BACKFILL_DAYS`, default 30, records only) |
| capture image, overview snapshot | right after a live event (the snapshot only shows the truck for ~1–2 min); history photos are fetched the first time someone opens them, then cached |
| recording of the overview camera, RTSP port 554 | the top view (section 2a), once a capture's recording is playable |

**An exit is vetoed only if the truck didn't move.** Standing in the yard circle 5 minutes after the exit camera isn't enough:
trucks often pass the camera and stand inside the circle for minutes, and a standing tracker reports rarely. On 5 Nov 2026
the first rule vetoed 7 of 18 real exits (the plate photo shows the truck leaving; GPS shows 69–228 m of movement or a late
crossing), while maneuvers moved 0–30 m. Now: confirmed if it crossed the boundary within the 5 minutes; vetoed if it moved
under 50 m from 2 min before to 5 min after the capture; otherwise unconfirmed, and it counts as a trip.

## 2a. Top view: the photo that shows the load

The overview cameras look down on the lane, but a live snapshot comes too late: by the time the event arrives the truck has
passed. So the picture comes from the camera's recording (`src/cameras/topview.js`). Everything below was measured on
5 Nov 2026 on 54 real captures, by comparing the frames with what the old bot sent. The old bot was right on most, and on
about one entry in four it sent an empty lane, a truck still far away, or the next truck.

| What the recordings showed | What the code does |
|---|---|
| The truck passes at very different moments: entries from before the capture to +6 s, exits −18…−4 s | Reads a wide window (entry −16…+20 s, exit −30…+4 s) and finds the moment in it |
| Often the truck is already in the first frame. Comparing with that frame makes the empty lane the "biggest change" (this was the empty pictures) | The background is the median of all frames: a truck covers a spot only briefly, and a truck standing still doesn't hide the next one |
| The window can hold the truck before or behind (at 15:32:00 the next truck's cab was sent) | Trucks are separate passes; the pass nearest the expected moment is taken |
| Sand or a tarpaulin on grey road is close in brightness, so the bed scores far below a bright cab | Compares colour. While the truck keeps driving forward, the frame after the cab is taken |
| Mixers often reverse through the picture | Forward is checked: for a reversing truck the frame near the best stays |
| Yo'l-2 also sees the public road | Only the lane counts (a polygon per camera, `topView.lane` in `src/config.js`) |
| Nothing there | Nothing is sent as if it showed the truck. The alert goes with the capture image and the live snapshot, if any |
| The NVR sometimes ends a stream early, without an error | A short read is tried again (3 tries) |
| Key frames every 2 s; the recording is served in real time, only the main stream is recorded | Key frames only: a fifth of the CPU of a full decode. Two reads at once peak at 167 MB in the production image |
| The NVR makes a recording playable in 2-minute steps, answering 400 before that | Asks every 15 s, up to 4 minutes past the end of the window |

**Live frames (18 Nov 2026).** The app also keeps the last 5 minutes of both overview cameras' live video, key frames only,
and looks for the vehicle there first. The recording is the fallback, for a window the live frames don't hold (the app just
started, or the live video broke off).

| What happened | What the code does |
|---|---|
| After the plant lost its connection on 17 Nov, the NVR stopped recording ch5 and ch6. Every top view failed | The live frames don't need the NVR to record. Switch off with `TOP_VIEW_LIVE=0` |
| Most passes come from our reader, 45 s to 3.5 min after the vehicle. The live snapshot taken then showed an empty lane | A live snapshot is attached only to a pass at most 10 s old. Otherwise the top view is the only overview picture |
| The picture waited for the NVR to make the recording playable (2 min) | From the live frames it is ready 5 s after the window ends |
| A vehicle read from behind (an entry on ANPR-2) took ANPR-2's overview, Yo'l-1, with exit timing | The overview is chosen by the way the vehicle went: an entry uses Yo'l-2. The window starts 16 s earlier, because the rear read came 13-16 s after the vehicle passed ANPR-1 |

Cost, measured on production: one ffmpeg per camera, 8% of a core and about 100 MB each. Key frames are 220-350 KB as
1280 px JPEGs, so 5 minutes of two cameras hold about 90 MB. The app's memory limit went from 512 MB to 900 MB. `/health`
shows each camera's frames, seconds held, restarts and last error under `topViews.live`.

ffmpeg runs as its own process: if it crashes or hangs, one picture is lost, not the server. At most `TOP_VIEW_WORKERS` (2) read
recordings at once. Each event's state is in `gate_events.top_view`, so a restart carries on, and a failing camera shows up in system health.

## 3. Server modules

| Module | Job |
|---|---|
| `src/gps/client.js` | GoGPS client: login, token refresh on 401, **one queue at ≥ 1 s spacing**, retries with backoff |
| `src/gps/normalize.js` | Raw rows → `{id, lat, lng, speed, course, status, recordTime, address}`; status mapping (section 5) |
| `src/gps/poller.js` | `getlastdata` every 10 s for the fleet; vehicle list hourly; position samples; yard visits |
| `src/cameras/*` | NVR client (digest auth), plate rules, in/out tracker (ports of the notifier) |
| `src/gate.js` | Camera pipeline: captures → decisions → gate events → GPS resolution → photos → notifications |
| `src/analytics.js` | Daily per-vehicle totals (rollups) and every analytics query |
| `src/places.js` | Named places on the map and the visits to them (section 6a) |
| `src/reys.js` | What counts as a reys, for every page and report (section 6b) |
| `src/stopfinder.js` | Stops out of position samples |
| `src/trips.js` | The trip record: passes into trips, km, stops, destination (section 6b) |
| `src/platelinks.js` | The owner's decisions about plates no vehicle has, with the evidence for them (section 6c) |
| `src/rules.js` | Alert rules (section 7) |
| `src/unknownstops.js` | The rule for a truck standing where nothing is named (section 6d) |
| `src/basemap.js` | The map's data, served from one file (section "The map") |
| `src/trackmap.js` | The picture of the way a truck came, drawn on map tiles, for that alert's Telegram message |
| `src/push.js` | Web Push subscriptions, per-device preferences, delivery, dead-subscription cleanup |
| `src/cameras/topview.js` | The photo with the load, from the recording (section 2a) |
| `src/notify/outbox.js` | Durable delivery queue, per recipient. A new channel is one `register()` |
| `src/telegram/*` | The bot: API client, commands, recipients, alert format, scheduled reports (section 7b); `webapp.js` checks the mini app's login (7c) |
| `src/holidays.js` | Days off, set with `/dam`: no scheduled reports on them (section 7b) |
| `src/reports.js` | Daily and monthly report, the yard and the camera-vs-GPS check as text |
| `src/gatedetails.js` | What GPS adds to a gate event: crossing, trip, fuel, today's km, odometer |
| `src/sse.js` | Live stream to browsers: positions, gate events, alerts, system health |
| `src/auth.js` | Users, roles, password hashing (scrypt), sessions (HttpOnly cookie), login throttling |
| `src/api.js` | JSON API with role checks |

### Data model (SQLite, `data/dispatcher.db`)

| Table | Size | Notes |
|---|---|---|
| `users`, `sessions` | people | role `owner` or `dispatcher`; sessions are hashed random tokens, 30 days (the mini app's: 1 day, `via = 'telegram'`); `users.telegram_id` is the Telegram account linked in the mini app |
| `vehicles` | 20 | synced from GPS hourly; the owner edits **type** (mixer / dump / excavator / other), the **real plate** when the GPS name differs, a display name, model (`make`), one full load and the driver. The fuel norm (`fuel_norm`) is kept for the analytics but no longer edited in Settings (the owner asked, 9 Dec 2026) |
| `positions` | ~30k/day | a sample when the vehicle moved > 25 m, changed status, or every 2 min; kept 180 days. Track replay, distance checks |
| `yard_visits` | | GPS: vehicle entered / left the yard circle |
| `cam_sightings`, `cam_passes`, `cam_presence` | | raw NVR records and the tracker's state (as in the notifier) |
| `gate_events` | ~150/day | one per real pass: plate, vehicle, direction, status (pending / confirmed / unconfirmed / vetoed / outside), time inside, photos |
| `daily_stats` | 20/day | per vehicle and day: km, engine hours, idling, fuel used, refuels, drains, trips out/in, avg turnaround, yard time, max speed |
| `fuel_events` | | refuels and drains (GPS `fuelInOut`) |
| `places`, `place_visits` | | areas the owner named, and the stays in them, worked out from `positions` |
| `alerts` | | rule hits; acknowledged by a dispatcher |
| `push_subscriptions` | | per device: endpoint, keys, preferences |
| `outbox` | | what is being delivered, one row per recipient |
| `tg_recipients`, `tg_alerts` | | chats added with commands; each alert's text and Telegram's copies of its photos |
| `kv` | | VAPID keys, health, last rollups, Telegram offset and report marks |

### Rollups

`daily_stats` is computed per Tashkent day from three GoGPS reports (one request each for the whole fleet:
`mileageAndMotohours` with `sampling=86400`, `fuelConsumption`, `fuelInOut`) and the local tables (gate
events, positions). Today is recomputed every 10 minutes; past days once; the last 30 days are filled on
first start. Analytics pages read only from SQLite, so they are instant and don't touch the GPS limit.

## 4. Roles and pages

Two roles. The owner sees everything the dispatcher sees.

The menu has five items: Bugun, Xarita, Reyslar, Transport and Hisobot. Darvoza (`#/darvoza`) is a tab of Reyslar: both
are the trip record. Umumiy (`#/tahlil`), Mashinalar (`#/hisobot`) and Joylar are tabs of Hisobot. Alerts open from the bell at the top, which shows the open count, and settings
from the user menu. Each page keeps its own address, and what is chosen on it (day, filter, truck) is in the address too.

| Page | Dispatcher | Owner | What it shows |
|---|:-:|:-:|---|
| **Bugun** (the first page) | ✓ | ✓ | How the day goes: the fleet by status, what needs attention, trucks in the yards, reys (against the usual by this hour), trucks at work, km and idle hours so far, where the reys went, who is out, who stands in which yard |
| **Xarita** (live map) | ✓ | ✓ | All vehicles live, over the map a list of those at work and those in the yards, with status filters; a truck's card (speed, where, since when, signal age, today's reys / km); follow mode; today's track; the road the pressed truck just drove; the yards on the map |
| **Reyslar** | ✓ | ✓ | A row per reys and the trucks on their way (section 6b); those to a place with no name with its street and a button to name it; filters by truck and place, where trucks went most, CSV, print |
| **Reyslar > Darvoza** (gate & yard) | ✓ | ✓ | A day's exits and returns at both yards, from GPS (`/api/passes`), with the photo when a camera saw it; vehicles that aren't ours and plates not read, from the cameras; who is inside now and for how long; filters; photo viewer; correcting a wrong truck |
| **Ogohlantirishlar** (alerts) | ✓ | ✓ | Rule hits (section 7): on top "Hozir muhim", then by kind; a truck with several is one line that opens. One, a truck's, a kind's or all are marked as seen |
| **Transport** | ✓ | ✓ | Every vehicle as a card with its picture, status, driver, place and today's figures; status filters |
| **A truck's page** (`#/transport/<id>`) | ✓ | ✓ | One day of one truck: the day as a coloured strip, the track with stops, the day in words (yards, road, stops, gate, fuel); reys or km over 14 days, L/100 km, days worked, places; the owner marks a stop as a place here |
| **Hisobot > Umumiy** | — | ✓ | At a glance: reys, km, fuel and utilization against the period before, day by day, what needs attention (fuel drains, over-norm fuel, idle vehicles, outside vehicles), the ten trucks that worked most |
| **Hisobot > Mashinalar** | ✓ | ✓ | Any range, a row per vehicle, totals, CSV, print. Six columns; "Yana ustunlar" shows the other six (`?sort=<column>` opens it sorted) |
| **Hisobot > Joylar** (places) | ✓ | ✓ | Visits to each named place for any range, which vehicles went, how long they stayed. The owner renames, resizes and deletes, and names suggested spots |
| **Sozlamalar** (settings) | own notifications | ✓ | Users (create, reset password, disable, role), vehicles (type, plate), alert thresholds, yard, system health |

### How the pages look

Redesigned in December 2026 to match the mini app (section 7c), light and dark together:

- **Pictures before words** (`public/js/art.js`, shared with the mini app): each kind of truck from the side, coloured by
  its status, number plates as on the truck, icons on a patch of colour. They are SVG and CSS inside the page, so they
  cost no request and follow the theme.
- **One truck finder** at the top of every page (`finder.js`): part of a plate, the display name or the GPS name. On the
  map it opens the truck's card, elsewhere its page.
- **The day strip and the day in words** come from the same parts (`day.js`), worked out from positions, or for older days
  from GoGPS's report, so the two always agree.
- **Darvoza works without the cameras.** Since the fleet moved to Hovli-2, the gate cameras see almost none of it, so our
  trucks' passes come from the trip record.
- **On a phone** a table row becomes one line with the figure that matters (`.as-rows` with an `.m-only` cell), or a card
  with labels (`.stack`); nothing scrolls sideways.

## 5. Live status

Checked on 3 Nov 2026 against `getlastdata` for all 20 vehicles:

| GoGPS `state` | Seen with | v2 status |
|---|---|---|
| 4 | speed 6–47 km/h | **Harakatda** (moving) |
| 2 | speed 0–9 | **Salt ishlamoqda** (idling: engine on, standing) |
| 3 | speed 0 | **To'xtagan** (parked) |
| 1 | last record 2–6 days old | **Signal yo'q** (no signal) |

Rule: no record for `OFFLINE_MINUTES` (30) → no signal, whatever the state; otherwise GoGPS's state decides
(it reported state 2 at 9 km/h, so speed does not override it); speed is used only when a row has no state
(> 5 km/h moving, > 0 idling, else parked).

**A traffic light is not a stop.** What people see (map, lists, counts, *who is where* in Telegram) turns to *To'xtagan* or
*Salt* only after the truck has stood on the road for `STOP_CONFIRM_MINUTES` (4). Measured on 14 days of our trucks, 7–21 Dec
2026: 8,587 stops away from the yards and places; 87% were over within 1 minute, 96% within 3, 97% within 4. In a yard a stop shows at
once, and so does a stop within 100 m of where the truck last stood (creeping in a queue). `poller.live` keeps both:
`status`, GoGPS's own, for everything that is stored, counted or alerted, and `shown` for people.

Inside the yard circle, or in a place marked as a yard (section 6a), the
card also says *Hovlida* (in the yard).

## 6. Analytics (owner)

Per day, per vehicle and for the fleet; ranges: today, yesterday, 7 / 30 days, this month, custom.

| Metric | Source | Why it matters |
|---|---|---|
| Reys = trips from a yard to a site, named or not (section 6b) | GPS positions and the trip record | the plant's output: deliveries made |
| Km driven, engine hours | GPS `mileageAndMotohours` | work done; maintenance planning |
| Utilization | vehicles with ≥ 1 reys or ≥ 5 km / vehicles with signal | idle fleet = unused capital |
| Idling share | `idlingTime / motohours` | fuel burned standing still |
| Fuel used, L/100 km, refuels | GPS `fuelConsumption`, `fuelInOut` (trucks with sensors) | cost; anomalies vs the vehicle's norm |
| **Fuel drains** | GPS `fuelInOut` | theft suspicion — always alerted |
| Turnaround (left a yard → back at a yard, 12 h at most) | trip record (section 6b), both yards | delivery cycle time |
| Time inside the yard (entry → exit) | cameras | loading queue |
| Outside vehicles | cameras | suppliers and visitors: count and time inside |
| Max speed | position samples | safety |
| Data health | positions, NVR, GPS | vehicles without signal, camera reads not matched to GPS |

What a tracker gets wrong is unknown on the pages ("—" or empty), never counted (`src/analytics.js`, constants with the
measurements): 23 h or more of engine time in a day (three trucks whose ignition input isn't wired: 24 h every day), and
a day's 20 km or more on 0 L (a stuck fuel sensor). Only a few trucks have a fuel sensor, so every fleet fuel figure says
how many trucks it is ("Yoqilg'i, 4 ta mashina").

The Umumiy tab keeps to the headline: reys, km, fuel and utilization against the previous period, one daily chart (a
day's bar opens that day in Mashinalar), an attention list and the ten trucks that worked most. Per-vehicle detail
(engine hours, idling, turnaround, refuels, max speed) is in the Mashinalar table. Bugun has the idle hours and their share
of the engine hours (`today()`, the same rules) in place of the fuel: 36–67% of the engines' time a day in Dec 2026, known
for almost every truck, while the fuel is known for 3 to 5 of them.

"Odatda shu paytda 8" under today's reys (`usualByNow`) is the middle of the last 14 days' reys **by this time of day**, days
without any left out; against whole days the morning would always look bad (33 by midnight, 6 by noon, 15 by 15:00, 25 Dec
2026). Not by weekday: four Sundays had 34, 9, 16 and 53. Nothing is said while the usual is 0 or fewer than 5 days had
reys. "Bugun qayerga" (`sitesToday`) counts the same reys by site, the nameless ones together.

The truck page's L/100 km and utilization come from the same query as the Mashinalar row (`byVehicle`), over the 14
days ending on the chosen day. A single day's utilization would only ever be 0 or 100%.

## 6a. Places

The owner clicks a stop on a vehicle's track, names it and picks a radius (150 m by default, 50–2000 m). The point
itself stays where the truck stopped. The yard already has a name, so it can't be marked, and a point inside a place
opens that place instead.

| Rule | Why |
|---|---|
| A visit is one stay in the circle with **≥ 5 min standing** | The same rule as the stop marks on the map. Driving through or a traffic light doesn't count |
| Inside again within 20 min: the same visit | GPS drift at the edge of the circle, a truck shuffling on site |
| A longer gap: a new visit if the vehicle reported from elsewhere meanwhile; the same visit if it reported nothing | A quiet tracker is not a trip |
| A visit belongs to the day it began | A stay over midnight is one trip |

This counts arrivals at a place, from GPS. The Joylar page shows them as visits; what makes a reys of a trip is in section
6b. Until 9 Dec 2026 the site counted reys as max(exits, entries) from the gate cameras; they were down for weeks after the
move to the home server. Then, until 25 Dec, a reys was a visit to a named place. The cameras' exits and entries stay in
`daily_stats` (`trips_out`, `trips_in`): a truck with no tracker (section 6c) has nothing else and counts by them. When the
refresh finds a visit begun or gone, it sends `stats`, so open maps load today's reys again.

`place_visits` is worked out from `positions` by bounding box, one day of samples at a time, giving way to other
requests in between. A new or resized place gets its whole history once; every 5 min the last 24 h are worked out again,
since records can arrive late. So today's counts can lag by up to 5 min. Nothing here writes to `positions` or runs in
the poller. Names appear in the live list and card, the vehicle's stops and timeline, and new alert texts; the GPS
address stays in the cards. On maps, places have their own layer under the trucks, in a passive grey. A name goes above
its place, else below, right or left, whichever covers no other name and not the middle of another place's or the yard's
mark. Zoomed out, places whose marks would sit on each other (a ring inside a ring: the filling station 1 km from the
yard, a site on the edge of a quarry's 2 km circle) fold into one mark with "+N" by its name, and a tap zooms in until they
come apart; a ring with no room for its name on another place's circle folds the same way. The yards never fold away,
and the yard's name is always shown. A mark smaller than its ring shows a dot in the middle, not a circle inside a
circle. Real places on 9 Dec, whole city in view: before, 7 of 12 names hidden and names on marks; now every mark drawn
has its name (two of them with "+3" and "+1"), nothing on anything.

**A second yard.** Since 30 Nov 2026 the fleet stands and loads at TBB Hovli-2, 3.8 km from the main yard (TBB-1, with the
gate cameras): main-yard stays of 5+ min fell from 25-70 a day to 0-7, while Hovli-2 had 30-54 visits a day, and 174 of
196 long-stop alerts from 30 Nov to 9 Dec were trucks standing there. So a place can be marked **"Hovli"** in its form
(`places.yard` = 1; the owner chose this, 9 Dec 2026). A yard is home everywhere: never a reys (`counts_trip` forced to 0),
trips start and end there (section 6b), no long-stop alert there (section 7), *Hovlida* on the live map and the vehicle
pages, its own group in the Telegram `/hovli` list and on the Darvoza page and the mini app's *Hovlida* tab (`/api/yard`
`others`, counted in "Hozir hovlida"; since when: the place visit going on, as in `/hovli`; a truck last heard there is still in
that yard's list, marked "signal yo'q", so the yards and "Hovlidan tashqarida" make up the whole fleet), "Hovlidan" on the Joylar
page measured from the nearest yard, the map's *Hovli* button shows them all, and a house icon on maps. `yard_visits`
and the gate check stay the main yard's: the cameras are there. Marking, unmarking, resizing or deleting a yard sends `yards`, and the trip
record is worked out again (0.5 s on the real month).

**Suggested places.** Hourly, a background search goes through the last 30 days of visits and groups those within 150 m
of each other. A spot with ≥ 3 visits by ≥ 2 vehicles is suggested to the owner (one truck parked at its driver's home
doesn't qualify): the 20 busiest, listed on the Joylar page and not drawn on the maps. Clicking a row shows the spot on
that page's map. The owner names it, which makes it an ordinary place, or ignores it. Dispatchers don't see
suggestions. The yard's surroundings and named places are left out.

An ignored spot stays away for 7 days. After that it comes back if it got at least 3 visits by at least 2 trucks since it
was ignored, the bar for a new suggestion; visits from before don't count. Ignoring it again starts over. The 7 days
is a judgement call, not a measurement: production has too little history to measure it.
An ignore can be undone from the message that follows it, or later from the folded list of ignored spots on Joylar.

**Thresholds, checked on real data** (production, 3–4 Nov 2026: about 1.5 days, 20 trucks, 12.7k samples). Worth
measuring again once there are some weeks of data.

| Threshold | What the data showed | Decision |
|---|---|---|
| Default radius 150 m | Visits per site at 75 / 100 / 150 / 200 / 300 m: 7/8/8/8/7, 8/8/7/7/7, 5/5/5/5/5. Stops at a site spread 11–105 m from its centre | Kept |
| Yard radius 150 m | 51 stops within 150 m of its centre, none from 150 m to 1 km | Kept |
| 5 min standing | Stops away from the yard: 511 under 3 min, 21 at 3–5 min, 75 at 5 min or more | Kept |
| A stop is not a visit | Trucks flicker to "moving" while they stand: 166 pieces were 49 visits | Pieces within 20 min and 150 m are added up |
| Return gap | Same-spot returns: 54 within 10 min, 4 at 10–20 min, none at 20–90 min | 20 min (was 10) |
| Spot grouping 150 m | At 100 m the busiest site split (9 visits fell to 7); 200–300 m changed little (10–11) | Kept |
| Must span several days | The two busiest sites by vehicles (7 and 5 trucks) were each used on one day | Dropped |
| Minimum visits | ≥ 5 finds 3 sites, ≥ 3 finds 6, all with at least 2 trucks | 3, showing the 20 busiest |

## 6b. Trips

`src/trips.js`, the Reyslar page. One row per trip: left the yard, where it went, when it came back, km, fuel, photos of both
passes. Rows are worked out, never edited, so they can be deleted and rebuilt (`trips_version` in `kv` does that when the rules change).

**When it left and came back.** A trip runs from leaving a yard to reaching one again: the main yard's GPS circle, or a place
marked as a yard (section 6a), whose stays are worked out from `positions` when the trips are. With the main yard alone,
7 Dec 2026 had 0 trips; with Hovli-2 too, 26 (and 22 reys). At the main yard it is as the Telegram alerts count it. The camera's
time is used only when GPS has none. The circle and the gate are different moments: on 5 Nov 2026 a truck passed the exit camera and stood in
the circle for 5 h, and another reached the circle at 17:49 and the entry camera at 14:57 next day. So a camera pass joins the GPS crossing the
same way with no crossing the opposite way between them, however long ago (up to 12 h out, 24 h in), rather than one within a short window. Two
camera passes the same way are two passes: the one between them went unseen, and the row says "not recorded" instead of guessing.

Left out, or marked, because of what the real month showed:

| Case | Rule | Real example |
|---|---|---|
| Wobbling at the circle's edge | Out and back within 10 min with no camera pass, at the same yard: not a trip | out for 14 s |
| Driving through a yard | In a yard's circle under 3 min with no camera pass: passing, not back (main-yard stays were under 1 min or 5+ min, nothing between) | 95 drive-throughs of the main yard, 30 Nov - 9 Dec |
| From one yard to the other | No stop away between them: flagged "Hovlidan hovliga", left out of counts like "Hovli yonida" | moving trucks to Hovli-2 |
| Stayed by the plant | Never farther than 1 km, or under 2 km with no stop away: flagged "Hovli yonida", left out of counts unless asked for | 0.2 km in 2 h |
| Days with no recordings | Over 24 h with 2+ stops on the plant's street: shown as an exit and a return, not one trip | 10-29 to 11-03, 491 km |
| Real long trip | Stays one trip | 49 h, 13 km, 1 stop there |

**Km and stops** come from GoGPS's moves and stops: positions came out 9% short (73.8 vs 80.7 km; the day's mileage report said 80.5). GoGPS takes about
48 s to answer for one day of the fleet, so `gps_segments` stores it: today every 15 min, past days once, slowly, on a third lane of the GPS client (`bulk`) so
it never delays an alert's report. Pages only read SQLite. Until the answer is in, km comes from positions and is shown with ≈. GoGPS has no coordinates in stops, so
a stop's point comes from `positions` (since 3 Nov 2026); older stops are told apart by address, with the plant's street learned from stops whose point is known.

**Where it went** is decided when a trip is read: the reys place it stood at longest, then any named place, else its longest stop away
from the plant (a mixer delivers, then waits hours at the methane station: the delivery is where it went). So naming a place changes past
trips at once. Many trackers give only "Ташкент" as the address, so naming places is what makes this column useful.

**Fuel** is asked once per finished trip, only for a truck whose sensor reported that day (14 of 60 vehicle-days when written).

**What a reys is** (`src/reys.js`, the owner's rule of 25 Dec 2026): **a trip out of a yard on which the truck stood at a site,
named or not.** It is the one count everywhere: Bugun, the map, the truck page, Reyslar, Hisobot, the mini app and the Telegram
reports (section 7b).

| Rule | Why |
|---|---|
| Named: a visit to a place that counts (5 min standing, section 6a) | The owner said it is a site |
| Not named: a stop of **15 min or more** elsewhere | 95% of real visits to named places stood 13 min or more, 90% 16; shorter stops are the road's |
| Only to a place marked "Reys hisoblanmaydi", by the yard, yard to yard, or no stop: none | The methane station is no work |
| Two sites on one trip: one reys, to where it stood longest | 1592 visits, 4 Nov - 24 Dec 2026: 65 were a second one on the same trip, mostly loading at one and unloading at the other |
| It belongs to the day the truck left | As the trip record |
| Still out, or GoGPS has not answered yet: stops are read from the positions | Today's count would lag by up to 15 min |

Before, a reys was a visit to a named place, so work at a new site was missing until somebody named it: on 24 Dec 2026 the pages
said 4 where 12 trips had gone to sites. Over 11-24 Dec it is 497 instead of 470, 45 of them to places with no name. It is worked
out when a page asks and never stored (14 days in 20 ms, 53 days in 78), so naming a place, resizing it or changing its kind
changes past days at once; a daily report already sent stays as sent. Only trips with a known point count: before 3 Nov 2026
there are no positions. Reyslar lists the reys and the trucks on their way; "Reys emas" adds the trips that are none
(`/api/trips?all=1`).

**Which yard.** Since 21 Dec 2026 a trip also says which yard it left and which it reached (`start_yard`, `end_yard`: `main`, or `p<id>` of a place marked as
a yard). `passes(day)` turns the trips into the Darvoza list: each exit with how long the truck had stood, each return with how long it was away, its km and
where it was. A trip from yard to yard is listed but not counted. When a truck crosses the edge of a yard place, trips are worked out at once: no camera is there to
tell of it.

## 6c. Unknown plates

`src/platelinks.js`, a card in Settings → Transportlar. Plates read often that no vehicle has count as outsiders, so their trips are missing from the reports (real: four plates
were 18% of all passes in 14 days). Regulars (4+ passes on 2+ days in 30 days) are listed for the owner, who decides once per plate, and can undo:

- **This GPS truck.** `plate_links` holds it rather than `vehicles.plate`, because setting `plate` turns off the "same digits and letters" match its usual reads rely on. Past passes move to the truck with status `history`.
- **Our truck, no GPS.** A vehicle of its own (`camera_only`, ids from 1e9), counted by the cameras alone: no GPS check to wait for, no GPS lines in Telegram, not on the live map, not "signal lost".
- **Not ours.** Stops asking, and learned matching can no longer claim it.

The suggestion comes from local records and stays quiet when unsure: which truck left the circle when the plate passed the exit camera (since the poller began), then which truck stood on the plant's
street at each pass (`gps_segments`, 90% of 10+ passes and 20 points ahead of the next truck). Checked on the 14 plates whose truck is known: 7 right, none wrong, 7 undecided. It found 10963DDA = 85 518 EBA (60 of 60, next 46).
Some trackers only ever report "Ташкент", so "may have no tracker" is never stated as fact.

## 6d. Standing where nothing is named

"Notanish joyda turibdi": a truck that stays 20 min (`UNKNOWN_STOP_MINUTES`) within 150 m of one spot that is not a
yard, not the main yard's street (500 m) and not within 100 m of a named place. The site's alert list, push and the
Telegram recipients are told once; when the truck leaves, the alert gets the time and the Telegram message is corrected
(`src/unknownstops.js`, `src/telegram/stops.js`). The owner asked for it on 10 Dec 2026 to see trucks going off their
usual way.

The rule was shaped on 37 days of the real fleet (4 Nov to 10 Dec 2026, 19 trucks, 3,864 stops of 5 min or more), then
replayed minute by minute over the same positions:

| Question | Measured | Decision |
|---|---|---|
| How many stops have no name | 608 of 3,864; 314 of them 20 min or longer, at 95 spots | Worth an alert, but not one per stop |
| What are they | About half are several mixers at one spot on one day: a site not named yet. A mixer's delivery at a named site lasts 47 min (median; quarter under 27) | The first truck is told; the others at that spot that day are named in the message |
| 20 min or longer | Per day, one message per spot: 4.6 at 20 min, 3.5 at 30, 2.9 at 45, 2.3 at 60. A lone mixer's stop is 15 min (median), 31 min at the third quartile | 20 min: ten minutes more saves one message a day and misses the short stops |
| Will it stay that many | Of 170 messages, 72 were at a spot told about before; new spots came at 1.8 a day | Naming a spot from the message stops its messages: about 2 a day once that is done |
| Just outside a circle | 21 messages within 400 m of a named circle, 14 of them within 100 m | 100 m around a named place counts as that place |
| The excavator | 20 lone stops, 213 hours: it works at one site for days | Left out by vehicle type |
| Nights | Trucks sleep in the yards on 380 of 412 nights; the others stood 20 min to 7 h at night | Checked day and night; outside `WORK_HOURS` the message makes no sound |
| "Moving" while standing | A mixer turning at a site reports 5–8 km/h; a truck moving about one site shifts 100 m | Standing is staying within 150 m of the stop's centre, whatever the status says |
| When it left | With "150 m away" as leaving, 12 of 161 replayed alerts got a wrong time: 6 trucks only crossed their site (150–260 m), 6 came back within 30 min. Lone wrong GPS points: 18 in 37 days of the whole fleet | Left = out of the spot (300 m, as "one spot") in two stored samples in a row. Replayed: 3 doubtful left, all real round trips |
| GPS silence | A standing truck reports every 2 to 10 min (99.9%); 53 gaps over 10 min in two weeks | A truck whose last report is over 10 min old is not counted as standing |

Replayed with the finished module, the last 14 days gave 3.9 messages a day (55 in all, 12 at night), each closed with
the time the truck left. After the review fixes of 11 Dec 2026, all 36 days gave 155 messages (4.3 a day, 23 at night),
all closed, a stay of 54 min at the median. An alert is watched for leaving for 7 days, so a weekend stop is closed too.

The Telegram message carries a picture of the way the truck came (`src/trackmap.js`: map tiles joined by sharp, the
track from the last named place with arrows, the named places around; the image needs a font, `font-dejavu` in the
Dockerfile), then: how long and since when, the truck, its kind and driver, GoGPS's address with the nearest named
place and its distance, where it came from and when it left there, and other trucks standing at the spot. Three buttons:

- **📡 Jonli kuzatish**: the bot sends a Telegram live location under the message and moves it as the truck moves, for
  an hour, at most every 20 s. Everyone in the chat sees it without an account. One per truck and chat.
- **🗺 Xaritada**: the truck's day in the mini app (track, stops, where it is now); the site's map without the mini app.
- **📍 Joyni nomlash**: the site's Joylar page at that point (`#/joylar?lat=&lng=`), with the form to name it for the owner.

Buttons are the bot's first callback queries: `Bot.action(prefix, run)`, pressed by anyone in a connected chat and by
admins. A long stop (section 7) is no longer raised where nothing is named: this alert says it sooner.

**Fuel drains go the same way** (owner's request, 16 Dec 2026): GoGPS's `fuelInOut` says when and how much, not where,
so the alert takes the truck's stored sample nearest the drain's time (within 10 min; every drain since 9 Nov had one
within a minute). The message: litres, truck, kind and driver, time, the named place it was in (or GoGPS's address and
the nearest place), and "Harakatda edi" with the speed when it was driving then. The picture is the hour before the
drain; buttons 📡 and 🗺 only. Nothing is corrected later. Drains are read with the day's GoGPS totals every 10 min, so
the message comes 10–20 min after the drain; outside `WORK_HOURS` without sound; one found over 2 days late is not sent.
In 70 days (7 Oct to 16 Dec 2026) there were 34 drains on the 4 trucks with a fuel sensor; 10 of them were 8–12 L, all
from one truck and often while driving.

## 7. Alerts and push notifications

| Rule | Default | Push |
|---|---|---|
| Gate entry / exit | every confirmed (or unconfirmable) pass | per device preference |
| Fuel drain | any drain reported by GPS | always, and Telegram with where the truck was (below) |
| Speeding | > 80 km/h in 2 consecutive samples | yes |
| No GPS signal | > 30 min for a vehicle active in the last 7 days; last seen in a yard: > 24 h (a parked truck's tracker sleeps: 69 of 110 alerts in 21 days, Dec 2026) | once per outage |
| Long stop outside the yard | parked > 90 min at a named place that is not a yard, 06:00–22:00 (anywhere outside the yards when `UNKNOWN_STOP_MINUTES=0`) | yes |
| Standing where nothing is named (section 6d) | 20 min outside the yards and every named place, day and night | yes, and Telegram |
| System health (section 7a) | a problem lasting ~3 min; recovery with the period | the owner's devices, and the bot's admins in Telegram |

**What is over closes itself** (`closeFinished` in `src/rules.js`, every minute): the signal is back, the truck of a long
stop drove on or came home, the truck left the unnamed place, our own downtime (told once it is over). Such an alert is
marked as seen at the moment it ended with nobody's name (`auto` in the API, "Tugadi: 11:38" on the pages) and stays in
"Barchasi". In 21 days to 25 Dec 2026 all 279 of these alerts ended by themselves, 240 before anyone had marked them, so the
bell counted what was long over. **A fuel drain never closes itself**: a person has to see it. Messages already sent are not
changed by this. "Hozir muhim", on top of the open ones: drains, critical faults and trucks still standing where nothing is
named (`urgent` in `public/js/alerts.js`), the newest first; Bugun's three alerts begin with them too.

Delivery is **Web Push** (VAPID): Chrome / Edge / Firefox on desktop and Android, and iPhone (iOS 16.4+) once
the site is added to the home screen (manifest + service worker included). Entry and exit notifications carry
the plate photo (Android/desktop) and open the event on tap. Open tabs get everything live with a toast.

Timing: entries are pushed right away; exits of fleet vehicles after GPS confirms the departure (usually
within a minute; vetoed maneuvers are never pushed); unread plates after the 90 s GPS match.

## 7a. System health: which link is broken

`src/health.js` checks every minute and names the broken link in plain words (Uzbek), so the person reading it
knows whom to call:

| What it sees | Message (short) | Who fixes it |
|---|---|---|
| This server can't reach the internet (1.1.1.1 / 8.8.8.8 don't answer, or GoGPS, the NVR and Telegram are all silent at once) | "Dispatcher serverida internet yo'q" — not a GPS or plant problem | whoever runs the server: router, provider, balance |
| GoGPS refuses the login | "GPS tizimiga kirib bo'lmayapti" — password changed | owner: update `GPS_PASSWORD` |
| GoGPS doesn't answer, our internet works | "GPS xizmati javob bermayapti" | GoGPS |
| NVR port refused (the plant's router answered) | "NVR javob bermayapti" — NVR off/rebooting, or port forwarding changed | plant: NVR |
| Nothing answers; router probe (`SITE_ROUTER`) also silent | "Zavodda internet yo'q" — provider, Wi-Fi/router or power | plant: internet |
| Nothing answers; router answers | "NVR javob bermayapti" — NVR off, hung or unplugged | plant: NVR |
| Nothing answers, no router probe configured | "Zavoddagi kameralarga ulanib bo'lmayapti" — internet, power or NVR, internet first | plant |
| NVR refuses the password | "NVR parolni qabul qilmadi" | owner: update `NVR_PASSWORD` |
| NVR says a camera channel is offline | "ANPR-1 kamerasi o'chgan" — camera power/cable | plant: camera |
| Disk < 1 GB or < 5% | "Serverda joy tugayapti" | owner / hosting |
| Two nights without a backup (`data/.backup-ok` older than 54 h) | "Zaxira nusxa olinmayapti" | owner: `~/backups/gps/backup.log` on the server |
| This server was off (heartbeat gap > 3 min) | "Dispatcher tizimi ishlamay qoldi: 10:02–10:15", reported after restart | — |

Our server's own internet is checked first; while it is down nothing else is judged (and no message can be
sent; the recovery message carries the period). The probe alone isn't trusted: on 12 Dec 2026 a probe host answered
through a 97-minute outage, and the messages blamed GoGPS and the plant. A problem is reported when it lasts 3 checks (~3 min) and is
closed with "✅ Tiklandi … Ishlamagan vaqt: 10:02–10:15" after 2 good checks; the closing also marks the outage
alert as seen. One left open by a restart in the middle of an outage is closed ten rounds after the start, unless the problem is still there. The banner over every page shows active problems; the app itself says when the *viewer's*
device is offline ("Qurilmangizda internet yo'q") or our server can't be reached ("Dispatcher serveri bilan
aloqa yo'q"). System messages go only to the bot's admins and the owner's devices (the owner's decision, 12 Dec
2026), and ignore quiet hours (per-device switch "Tizim holati"). An alarm still waiting to be sent when its problem
ends is dropped: the recovery message tells the whole story, and the alarm after it would look like a new outage.

When this server is completely down nobody inside it can send anything: an outside uptime check on
`https://tbb-gps.uz/health` (START_PROJECT.md) covers that.

`/health` always answers 200 while the process runs, so a GPS outage never makes Docker restart the app. Its `gps`
field is true only if GoGPS answered within the last three polls and a minute (90 s at the usual 10 s poll). Its
`nvr` field still only says the NVR has answered at least once since the start.

## 7b. Telegram

The bot was a separate Python program reading the same NVR and GPS account. It is now part of this app. There is one gate
pipeline: the same events, decisions and photos reach the web page, the phone and Telegram.

```
capture → tracker → gate event ─┬─ 'gate' (page, push: entries at once)
                                ├─ GPS resolution ── top view ── 'gate:final' ──┐
                                                                                ├─ outbox ── Telegram
 health ('alert', system) · schedule (07:00, the 1st) · commands ───────────────┘
```

**How it is built to grow.** Each piece has one job and knows little of the others:

| To add | Do this |
|---|---|
| A bot command | One line in `src/telegram/commands.js`: name, who may use it, what it runs |
| A delivery channel (SMS, e-mail, ...) | `outbox.register('sms', send)` and subscribe to the bus. Queueing, retries and give-ups are there |
| Another reaction to a finished gate event | `bus.on('gate:final', ...)`. Writing to the database there joins the transaction that marks the event done |
| A self-check | `health.addCheck(part, label, fn)`: confirmation, recovery message and the Settings row come with it |
| A camera or different lane | `topView` on the camera (`CAMERAS_JSON`) |

**Exactly once.** An event is marked final and its deliveries queued in one transaction, each delivery with its own dedupe key.
Reports are queued together with their day's mark. So a crash can delay a message but neither lose nor repeat it. All pending work
(top views, finals, deliveries) lives in the database and carries on after a restart.

**Timing.** As with the old bot, an alert goes out when the top view is ready: 1.5–3 min after the capture, because the NVR makes
the recording playable in 2-minute steps. An exit whose truck hasn't moved 50 m yet waits up to 5 minutes for the veto; one that
has goes out right away. Later than 6 min, the alert says it is late. After an outage, events up to `CAMERA_CATCHUP_HOURS` (6) old are still alerted, marked late.

**Reports: km and fuel come from `daily_stats`**, the same numbers as the Hisobot page: `/bugun` refreshes today's first, `/oy`
takes a second instead of minutes. **Their reys are the site's** (section 6b), not gate exits: after the move
to the home server the NVR was unreachable for days and the cameras counted 0 trips while GPS had 81 place visits (2 Dec
2026). A place can be marked **"Reys hisoblanmaydi"** in its form (`places.counts_trip` = 0): the second yard and the
methane station were 62 of those 81 visits. Trips only there are not counted, and not shown in the report either (the owner
asked, 9 Dec 2026).

The report is kept short (the owner found a long one hard to read): a line of totals ("22 ta reys · 19 mashinadan 10
tasi yurdi", km only in the table), then **one table, a truck per row and a counted place per column**: the truck's reys
first, then the places, km, fuel drained (when any), its driver's first name (the owner asked; written surname first,
as in their own list) and its kind, and a Jami row. The truck's kind, model, one
full load and driver are set in Settings → Transportlar (`vehicles.type`, `make`, `capacity` + `capacity_unit`, `driver`; GoGPS's own model is "A/V" or "N/V" and is
synced over, so the owner's model has a column of its own). The load is kept but not reported: the owner tried a volume
line (reys × one full load) and dropped it. Under the totals, how many of each kind drove ("🚛 Mikserlar: 13 tadan 10
tasi · 🚚 Samosvallar: …"). Drivers do take another truck some days (on 7 Dec 2026 four drivers at work had
trucks that stood while four trucks "with no driver" worked, each of the same kind), so the name is whom the truck is
given to, not who drove it. Names live in the database only, never in the repository. The totals line
says how many of the fleet (active, followed by GPS) made reys. Only those get a row (and a truck with a fuel drain, so
the warning isn't lost); the rest share one "Yurmadi" line even if they drove some km (the owner asked, 9 Dec 2026), so
every truck is accounted for. With no reys at all the table is left out. Those GPS heard nothing from in the period (no row in `positions`,
which keeps every record since 28 Oct 2026) go on their own "📵 Signal yo'q" line with the day they went silent: a dead
tracker is not a parked truck. Before the first position, or on a day with none at all (the app down), they stay
"Yurmadi". Fuel used is left out: 4 of 19 trucks have a sensor, and a truck idling at the yard showed 22 L "used" (7 Dec).
Reys to places with no name are the last place column, "Nomsiz joy", and a line under the table with a link to the
Reyslar page showing them alone, each with its street and a button to name it. Vehicles link to the mini app, places to the site's
Joylar page for the report's days. The camera-vs-GPS warning goes to the admins as its own message, not into the report.

Reports are sent as **rich messages** (Bot API 10.1, `sendRichMessage`: headings, tables, lists). Each is also written as
ordinary HTML (a line per truck, as there are no tables there), which goes instead when Telegram answers 400 or 404 (an older Bot API server, markup it can't parse),
split at lines when longer than 4096 characters. Other errors are retried by the outbox as usual.

The daily report goes twice (`REPORT_TIME=07:00,20:00`, since 9 Dec 2026, the owner's wish):

| Time | Covers | km from |
|---|---|---|
| 07:00 | **the day before, whole**, 00:00 to 00:00 (at 22:00 it missed the mixers' late deliveries: 2 reys after it on 7 Dec 2026) | the day's stored totals, rolled up after midnight |
| 20:00 | **that day, 00:00 to 20:00**, "· 20:00 holatiga", also when sent later (the app was down at 20:00) | GoGPS, asked for those hours as the report is made (the stored totals go on growing); its stored km so far if GoGPS fails |

A time before noon is the day before; after noon, the day to that time. Reys are of trucks that left in the period
and had reached a site by its end, and "Signal yo'q" means nothing heard in it. A truck that reached a site just before 20:00 and hasn't stood
there 5 minutes yet (15 where there is no name) is no reys at 20:00: it is in the next morning's report. The morning report is sent only until
noon, so an app started in the evening doesn't send a day the group already has; `/kecha` gives it any time. The
month's report goes on the 1st with the morning one, whole, and the camera check for the admins with it too (once a
day). Gate alerts are unchanged: photos with an HTML caption.

**Days off** (`src/holidays.js`, kv `holidays`, the owner's wish, 30 Dec 2026): an admin sends `/dam 31.12-04.01`. On those days
no scheduled report goes out, and the morning after doesn't report the last day off. So the working day just before them has
only its evening report; `/kecha` still gives it whole. A month that ended meanwhile is reported on the first working
day. Alerts, health messages and the commands don't change.

**Moving from the old bot:** `scripts/import-notifier.js` and START_PROJECT.md. Its learned aliases are not imported, on purpose: the
evidence is noisy (it maps 10834HDA to the GPS vehicle named 10 870 HAD). Mixers are matched by the app's own "same digits and
letters" rule, which also gives them GPS details the old bot lacked.

## 7c. Telegram mini app

`public/tg/` and `public/js/tg/`: a phone-sized, mostly read-only version of the app that opens inside the bot. Plan and
decisions: docs/telegram-mini-app-plan.md. It reuses everything: the same API, live stream, role checks, `api.js`,
`ui.js`, `map.js` and `app.css`. Only acknowledging alerts writes anything.

**Login.** Telegram gives the page `initData`, signed with the bot token. `POST /api/auth/telegram` checks it
(`src/telegram/webapp.js`: HMAC, at most a day old) and, when that Telegram account is linked to a user, sets the usual
session cookie, with `via = 'telegram'` and a one-day life; the next opening makes a new one. Not linked: the page asks
for the site login once (`POST /api/auth/telegram/link`, throttled per address and per Telegram account like the login
form) and stores the Telegram id on the user. One Telegram account per user and the other way round; linking moves it
and ends the sessions the move takes away. Unlinking (the person in the app, or the owner in Settings → Users) ends the
mini app's sessions and leaves the site login alone. Disabling a user ends both.

**Groups.** Members of a Telegram group can open it without an account: the map alone (`/xarita`) or all of it as a
dispatcher (`/ilova`), an hour at a time, their membership asked again each time (docs/telegram-mini-app-plan.md, section 9).

**Opening fast.** Each request goes through the tunnel to the home server and back (250-400 ms), so opening takes two in a
row: the page, then one that brings the login and the whole first screen (`screen: true`, `firstScreen` in `src/api.js`;
a map group member gets the map's data only). `js/tg/early.js` sends it without waiting for Telegram's script or our own
files. The page names its files under `/tg/v/<version>/`, a hash of their content (`filesVersion` in `src/http.js`), so
phones keep them for good and never mix two versions: Cloudflare has browsers keep `/js/` and `/css/` for 4 hours
whatever our header says. Leaflet and the other tabs' files load after the first screen. Measured 16 Dec 2026 on simulated data with
250 ms per round trip: first opening 3.1 s before, about 1.1 s after; later ones 2.1 s and 1.1 s. A screen opened again draws its
last answer at once and then asks for news (`keep`/`last` in `parts.js`).

**The first screen** (Bugun) has no list of alerts: a bell with how many are open. Behind it they are as on the site, by
kind and in it by truck (`public/js/alerts.js`, shared): a truck with several is one row, "3 marta". After the fleet come how many trucks are in the
yards now, the reys done so far and how many trucks have worked (a reys or 5 km), then the road and the idle hours, and the day's five busiest sites. Exits and returns
are not counted here (the owner, 21 Dec 2026: no use to them); the passes are on Darvoza. The site shows the same five and six sites;
on a phone nothing more, on wider screens also who is out (as many as
reach the end of the card beside it, the rest on a press) and who stands in which yard.

**Looks like Telegram.** No header of our own. The colours are Telegram's (`--tg-theme-*`, `css/tg.css`); status colours
stay the site's. Telegram's own back button, big bottom button (all alerts seen), dialogs (which maps app, confirm),
"Settings" in its ⋮ menu (account, full site, unlink), vibration, and the home screen icon, offered once from the third
opening. What an old Telegram lacks does nothing or has a plain substitute (`js/tg/telegram.js`).

**Serving.** `/tg/` gets its own Content-Security-Policy, which also allows `https://telegram.org` (Telegram asks for its
script to be loaded from there). Every other page keeps `script-src 'self'`. Frames stay forbidden, so Telegram Web in
a browser (which shows mini apps in a frame) is not supported; Telegram's apps open the page directly.

**The bot.** With `TELEGRAM_MINI_APP=1` and `PUBLIC_ORIGIN` set: the menu button in private chats opens the app (set once,
remembered in `kv`; put back to Telegram's own when switched off), `/app` answers with a button (private chats) or a
`t.me/<bot>?startapp` link (groups, where Telegram allows no in-chat app buttons), and every gate alert and outage message
ends with an "Ilovada ochish" link: `startapp=e<event>` opens the pass, `v<vehicle>` a truck, `a` the alerts. A link, not
a button, because gate alerts are photo albums, which can't carry buttons.

### The map

The map under the trucks is drawn by us, in the style of a navigator: streets with names and one-way arrows, water, parks,
houses with their numbers close up, filling stations, stations, the airport, Tashkent's districts. No shops, footpaths or
borders. The data is OpenStreetMap's, free and without a key; nothing is asked of another service while the site is used.

- **Data:** `data/basemap.pmtiles`, all of Uzbekistan (about 610 MB), cut from Protomaps' daily build by
  `scripts/basemap.sh`. On the server cron runs it on the 1st of each month (log: `basemap.log`), so new streets
  appear; the app sees the new file within a minute. If anything is wrong with the new file, the old one stays. `src/basemap.js`
  finds a tile in the file and sends it as it lies there (gzipped), at an address with the file's version in it, so a
  browser keeps it for good. `BASEMAP_FILE` names another file.
- **Drawing:** `public/js/basemap.js` holds the style, light and dark. MapLibre GL JS draws it on the graphics chip, as one
  layer under Leaflet's (`maplibre-gl-leaflet`), so trucks, places and tracks are the same Leaflet code as before. Names use
  the phone's own font, so there are no font files. The districts' names are in that file: the data has none.
- **By night** the map steps back: zoomed out only the big roads show, dimly, and they brighten close up. The trucks, the
  yards and the places are what is lit (since 21 Dec 2026: with the same detail as by day, trucks and places got lost in it).
- **The way of a pressed truck** (since 21 Dec 2026): a green line from where it last really stood to where it is, a ring at
  the start, the whole of it in view, and on its card "TBB Hovli-2'dan 15:37 da chiqqan". For a truck that stands, the way
  that brought it there. `GET /api/vehicles/:id/way` (`src/way.js`) gives the start, the live stream the rest (`Trail` in
  `public/js/map.js`). Really stood is 4 minutes or longer in one go, the same rule as the status (section 5): a traffic
  light is a part of the way. Moving about inside one named place is still one stop. Dotted where there was no signal for 4
  minutes and 300 m or more. At most 24 hours back; a map group member sees today's only. No line until a truck is pressed.
  Checked on 5 days of the real fleet (1,186 moments): a way is 13 km and 34 minutes (medians), 4 in 5 start at a named place.
- **On a phone** (`public/js/calm.js`: the mini app, and the site's live map up to 699 px; since 21 Dec 2026) the map shows
  what matters at its zoom. A truck is a round mark with its number ("870"). Trucks standing in a yard or at a named place
  are a count by its name ("TBB Hovli-2 8") until the circle is 80 px or more in radius; trucks on top of each other are one with
  "+1". A tap on either zooms in until they come apart. A place with no truck is a dot, named from zoom 13. Names cover neither
  each other nor a truck or its "+1"; with trucks on every side, the yard's name goes to the nearest free room. In the mini app the search, the status filter and the list are one bar at the bottom.
- **Size:** MapLibre is 415 KB compressed, once per phone; the mini app fetches it after its first screen. A view is 50-450 KB
  the first time and nothing after.
- **Without it:** no file, no WebGL 2 on a real graphics chip, or MapLibre not loading: the map shows OpenStreetMap's
  pictures through `src/tiles.js`, as before Dec 2026. Removing the file switches everybody back at their next opening.
  The pictures in Telegram alerts (`src/trackmap.js`) always use those.

### An update shows at the next page load

The site's page names its files under `/v/<version>/` in the same way as the mini app's (`readPages` in `server.js`), since
21 Dec 2026: before, browsers kept `/js/` for 4 hours, and one showed the old map with the new labels. The plain
addresses (`/js/main.js`) still work, for pages opened before that. A page left open keeps its old files until it is loaded again.

### Map tiles must not hold up the GPS polls

On 5 Nov 2026 live GPS stopped for 12 minutes while the map was in heavy use, although GoGPS and our internet were
fine. Node resolves hosts at most 2 at a time, in one queue, and a request that gives up leaves its lookup in that
queue. Each tile could open a new connection, so about 2,300 tiles queued lookups at 570 ms each and the GPS polls
timed out behind them, for minutes after the tile requests had stopped. Three things prevent it now:

- `src/tiles.js`: at most 6 requests to the tile server at a time. Up to 200 wait for at most 10 s, then get a 503 and
  the map asks again. A tile the browser no longer wants leaves the line.
- `src/dnscache.js`: one lookup per host at a time. A known answer is used at once and refreshed in the background
  after 60 s; after an hour the resolver is waited for. If the resolver fails, the last answer keeps working.
- `docker-compose.yml`: the container uses 1.1.1.1 and 8.8.8.8 (about 60 ms) instead of the machine's Tailscale
  resolver (about 560 ms). The app has no Tailscale names to resolve; if one is ever added, this has to change.

**The look.** `js/art.js` (the site uses it too) draws the trucks (one picture for each kind, coloured by status through `--art`) and number
plates as SVG and CSS in the page itself, so they cost no request and follow the theme. The bar on a truck's page is its day from the track; more than 10 minutes without a point is left empty, not counted as driving.

## 8. Security

- GPS and NVR credentials, VAPID private key: server environment / database only. Nothing secret in the page.
- Passwords: scrypt with per-user salt; login throttled per IP; sessions in HttpOnly, `SameSite=Lax`,
  `Secure` cookies; state-changing requests must be JSON with a matching `Origin`.
- Role checks on every API route; photos only for logged-in users.
- The first owner account comes from `OWNER_USERNAME` / `OWNER_PASSWORD` on the first start; more with
  `npm run user`.

- The mini app: the bot token is also the key that signs who opened it, so it stays on the server; `initData` is never
  logged. After linking, whoever holds that Telegram account opens the app without a password: turn on Telegram's
  two-step verification, and unlink in Settings → Users when a phone or person leaves.
- The bot token and the RTSP login are server-only. Neither appears in logs or error messages: Telegram errors are reduced to a code,
  ffmpeg's messages have the URL removed.

**Action needed:** the live site has been publishing the GoGPS password in its HTML. Change the GoGPS
password after v2 is deployed. The NVR's ports 8008 and 554 are open to the internet: restrict them on the site router to 5.182.26.55.

## 9. Rollout

1. Deploy v2 (same server, `docker compose up -d --build`), log in as owner, create dispatcher accounts.
2. Check the map against GoGPS and the gate feed against the Telegram alerts for a day.
3. Set vehicle types and real plates in Settings → Vehicles.
4. Change the GoGPS password. Ask dispatchers to install the app on their phones and allow notifications.

## 9a. Backup and restore

`scripts/backup.sh` runs on the server at 03:30 every night (cron, installed as `~/bin/gps-backup.sh`: install it again after
changing it). `~/backups/gps/YYYY-MM-DD` gets the database, copied by SQLite's own backup while the app runs, then opened
and checked, and `.env`; 7 nights are kept. New gate photos go to `~/backups/gps/photos`. It takes 6 s, about 26 MB a
night (21 Dec 2026). The copies are on the same disk as the data: they cover a bad update or a deletion by mistake, not a
dead disk.

To go back to a night's copy, on the server:

```sh
cd ~/Projects/gps && docker compose stop app
mkdir -p ~/before-restore && mv data/dispatcher.db* ~/before-restore/     # keep what was there, with its -wal and -shm
zcat ~/backups/gps/YYYY-MM-DD/dispatcher.db.gz > data/dispatcher.db
docker compose up -d app                                                  # an older copy is brought up to date by itself
```

Lost photos: `cp -an ~/backups/gps/photos/. data/photos/`. Lost settings: `~/backups/gps/YYYY-MM-DD/env` is `.env`.

## 10. Later

- Yard geofence in GoGPS itself; camera direction from the plate side (front/rear).
- Orders / deliveries: link trips to customers (the bot in `bot.txt` takes orders into Google Sheets).
- Driver assignments (`DriversVehiclesAssignments`) once drivers are entered in GoGPS.
- Maintenance reminders by engine hours / km.
