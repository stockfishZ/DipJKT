# DipJKT — Product Requirements Document (PRD)

**Status:** v1.3 (Updated to match shipped live app)
**Last Updated:** 2027-01-02
**Scope:** Non-commercial portfolio / community project (`$0` free-only data & hosting)
**Platform:** Mobile-first Web App / Installable PWA (`https://dipjkt.vercel.app`)
**Coverage (v1):** Core DKI Jakarta (Central, South, West, East, North)

---

## 1. Product Overview

### The Problem
Navigating Jakarta's public transit (*transum*) is intimidating if you don't already have the map memorized. Anyone trying to get from Point A to Point B often doesn't know:
- Which stations, bus stops (*halte*), or Mikrotrans loops exist near their start or destination.
- Whether public transit alone can realistically get them there.
- How to combine walking, Gojek/Grab (*ojol*), trains, buses, and Mikrotrans based on how they feel *right now* (carrying heavy bags, caught in the rain, tight budget, tired feet).
- Which stretches usually clog up at this day/hour, or where rain, storm warnings, or floods are happening along the trip.

### The Vision
**DipJKT** plots the smartest, most practical route from A to B in Jakarta — **adapted to the person taking the trip and the conditions along the way**. Instead of returning the same rigid route for everyone, DipJKT weighs walking limits, ride-hailing comfort, budget, transfers, active trip conditions, historical Jakarta road congestion, and live weather/flood reports.

### Why DipJKT Instead of Google Maps?
| Gap in Google Maps | What DipJKT Does Better |
| :--- | :--- |
| Doesn't blend Gojek/Grab with public transit in one route | Suggests *ojol + transit* bridge legs when a stop is too far to walk |
| Treats every rider the same | Personalizes around walking limit, *ojol*/car comfort, budget, max transfers, and priority trip conditions (*Heavy bags*, *In a hurry*, *Avoid crowds*) |
| Can return dead ends or frustrating results on strict rules | Never returns a blank screen — ranks from **Best Matches** down to **Fallbacks**, labeling every relaxed rule |
| Misses or poorly explains Mikrotrans (`JAK.*`) loops | Models 98 Mikrotrans lines (71 directional loops, Rp0) with curb-hail guidance |
| Hides weather & flood trade-offs per stretch | Shows an auto-opened `LiveWeatherCard` (with 1-tap weather confirmation/override) and level-baseline `RouteConditionsStrip` highlighting wet/stormy/flooded stretches above each leg |
| Forces account walls or cluttered onboarding | Opens straight to a calm, label-free frosted map arrival screen leading into the full planner via **`Lets Dip! →`** (Tutorial tab removed) |

---

## 2. Target Audience

DipJKT is built for **anyone** moving around Jakarta — locals who still find *transum* confusing, newcomers, students, tourists, and daily commuters alike — keeping the interface simple enough to use without a separate tutorial screen.

---

## 3. Core Agreed Decisions (Snapshot)

| Area | Decision |
| :--- | :--- |
| **Platform** | Mobile-first PWA with auto-updating service worker (`no-cache` app shell) |
| **Transit Data** | TransJakarta Static GTFS + curated Core DKI rail — **202 lines**, **6,807 stops**, **70,032 HD road-snapped vertices** |
| **Area Covered** | Core DKI Jakarta (Central, South, West, East, North) |
| **Transit Modes** | MRT (1), LRT (2), core KRL (6), TransJakarta (95: 14 BRT 24h, 17 cross-corridor, 64 feeders), **plus** 98 Mikrotrans (`JAK.*`) lines at Rp0 |
| **Traffic Model (DipML Path B)** | Historical congestion model from Zenodo v2 (`n>=1000`/`>=600`) + normalized TomTom 7×24 curve across 8 periods (rail stays immune) |
| **Live Weather, Votes & Floods** | **44-kecamatan** BMKG ADM4 forecasts (42 mainland + 2 island), strict DKI-only CAP alerts, 24h-filtered PetaBencana floods, plus `$0` rider weather-vote confirmations (`30 min` TTL, `>=3` / `60%` community quorum) |
| **Gojek / Grab Legs** | Distance-based fare/time range, GoCar/GrabCar preference on live/voted rain, and branded **Open in Gojek** / **Open in Grab** app handoff buttons |
| **Personalization UX** | Saved **Preferences** (Two-Track icon) + 1-tap **Trip Conditions** (`Heavy bags`, `In a hurry`, `Avoid crowds`; `Raining` chip retired in favor of live/voted weather) |
| **Place Search** | **2-layer hybrid**: Layer 1 in-app (`curated-layer1-v2`: **6,308** indexed entries — **54** curated + **6,212** deduplicated stop clusters from **6,807** stops + **42** mainland *kecamatan*; **57/57** Rust↔TS parity) + Layer 2 Rust read-only SQLite FTS5 (`jakarta-fts5-v1`: **200,688** OSM + Overture DKI places/streets/*gang*/POIs, `0 MB` in browser) |
| **Strict Filter Fallback** | Ranks from Best Match down to Fallbacks and labels exactly which rule was relaxed |
| **Language** | Full English (`EN`) and Bahasa Indonesia (`ID`) toggle (`484/484` keys) |
| **Accounts** | No login required; preferences, recent trips, and local weather votes stay on-device |
| **Data Feedback** | Header **Report a Problem** button + route-attached reporting backed by SQLite / Turso |
| **Tech Split** | **100% Rust** (`Axum`) backend & routing engine; **React 19 + MapLibre GL** frontend with parity offline fallback |
| **Cost Constraint** | **$0 free-only** datasets and hosting (non-commercial) |

---

## 4. Core User Experience & Screens

### 4.1 Calm Arrival Home & Map Planner
- **Calm Arrival Home (`viewMode = 'home'`):** Opens over a frosted, label-free live MapLibre map displaying the brand mark, Current → Target capsule (`Where we at?` / `Where we dippin?`), and a **`Lets Dip! →`** button (stays on Home even after both pins are picked until tapped).
- **Single-pill header:** Brand logo on the left; `EN`/`ID`, Preferences (Two-Track `Settings2` icon), and **Report a Problem** on the right. *(Tutorial tab removed.)*
- **Side-by-side Current → Target capsule:** Guided aurora glow highlights whichever endpoint(s) still need picking. Searches **6,308** instant indexed Layer 1 entries (54 curated landmarks + 6,212 deduplicated stop clusters from 6,807 stops + 42 mainland *kecamatan*) and merges **200,688** Layer 2 Jakarta-wide streets, *gang*, *kelurahan*, malls, offices, campuses, and POIs from the Rust FTS5 API (`limit=10`, max `20`). Supports Indonesian/EN abbreviations (`jln`/`jalan`, `gg`/`gang`, `ps`/`pasar`, `st`/`stasiun`, `rs`/`rumah sakit`, `sman`/`sma negeri`, `jaksel`, etc.), single-kota `isPureDistrict` scoping, typo transpositions (Damerau-Levenshtein OSA), `Sbr.` display expansion (`Across` in `EN` / `Seberang` in `ID`), full ARIA combobox keyboard nav (`ArrowDown`/`ArrowUp`/`Enter`/`Escape`), and map pin drop. *(Dropdown stays clean when empty.)*
- **Controls row:** Exact live Jakarta departure clock (`WIB`, editable day/hour for DipML planning) and **Live Weather** glass pill opening the animated 44-kecamatan weather card (with **`Include rain delays`** toggle and **`"Is our weather accurate in {{area}}?"`** confirmation strip).
- **1-tap Trip Condition switches:** `Heavy bags`, `In a hurry`, `Avoid crowds` (single row on `390px` phones; `Raining` chip retired).

### 4.2 Preferences Setup (Saved on Device)
Sensible defaults work out of the box and can be edited anytime:
1. **Max walking distance** (e.g., 250 m / 500 m / 1 km / 1.5 km+)
2. **Ride-hailing comfort:** Motorcycle (*ojol*: GoRide / GrabBike) On/Off; Car (GoCar / GrabCar) On/Off
3. **Max budget per trip**
4. **Max transfers** (Direct / 1 / 2 / Any)

### 4.3 Ranked Route Results
Grouped without ever returning a blank dead end:
1. **Best Matches** — Follow every saved preference and active condition.
2. **Close Alternatives** — Relax 1 rule to save meaningful time/cost/effort (labeled plainly).
3. **Efficient Fallbacks** — Most practical ways when strict rules leave no match.

Each card emphasizes **Time** (largest, boldest `Plus Jakarta Sans` hero numeral) over **Price**, paired with side-profile squircle mode badges, walk distance, transfers, and match/rule badges.

### 4.4 Route Detail View
- **Auto-opened compact `LiveWeatherCard`:** Animated sky/rain/storm/moon glass canvas (with LRU cloud-deck cache) showing origin/destination *kecamatan* weather (`Start | End` cross-fade), active DKI-only storm warnings, fresh (`<=24h`) flood reports, **`Include rain delays`** toggle, and 3-state **`"Is our weather accurate in {{area}}?"`** confirmation strip (`Yes` / `Not right` → `Dry | Light rain | Heavy rain | Storm` → `Undo`).
- **Inline Update Notice (3-tier pinning):** Voting keeps the user pinned on **Route Steps** without kicking them back or flashing blank — showing a slim inline banner beneath the weather card (`"Thanks — routes updated. Car now #1."` + `See options`, amber `"Turn on"` prompt when heavy rain is voted with rain delays OFF, or quiet green thank-you).
- **Level-baseline `RouteConditionsStrip`:** Horizontal route line with floating icons and compact badges directly above each stretch (icon-only bullet-nose icon for rail; numeric delays like `+11m`; hides `"All dry"` when calm).
- **Step-by-step instructions** with plain-English delay notes inside each affected leg, highlighted map path, Mikrotrans *"Hail along this side of the road"* notes, and branded **Open in Gojek** / **Open in Grab** handoff links.
- **Report a Problem** pre-attaches the selected route when triggered from detail view.

---

## 5. Personalization, Priority & DipML Ranking

### Strict Condition-over-Preference Priority
Physical trip conditions (`Raining`, `Heavy bags`, etc.) **override softer saved preferences**:
- Active conditions dampen preference penalties so safety/comfort comes first (e.g., offering car *ojol* or covered rail when raining/carrying heavy bags instead of forcing an exposed walk or motorcycle).
- `compare_routes` ranks by closed status → condition conflicts → score → tier.
- Conflicting switches are explained plainly in route cards rather than hidden.

### DipML Path B (Historical Traffic) & Live Modifiers
- **8 time-of-day periods + normalized 7×24 curves:** Captures patterns like Wednesday evening peaks, Friday midday prayer dips, and busier Saturday late nights without storing proprietary raw speed tables.
- **Rail stays immune:** MRT, LRT, and KRL avoid road congestion multipliers.
- **Honest per-leg coverage:** **118** lines backed by strong road data (`road_data`), **71** `partial_road`, **4** East Jakarta `area_estimate` (`jak-16`, `jak-20`, `jak-22`, `jak-37`), and **9** `rail_immune`.
- **Live weather/flood layer (when server fetches succeed):** 44-kecamatan BMKG conditions, DKI-only CAP nowcast storm polygons/affected *kecamatan*, rider weather-vote confirmations (`>=3` / `60%` quorum, `30 min` TTL), and PetaBencana flood zones (`last_updated` within 24 hours so stale polygons never stay stuck).

### Fallback Guarantee
1. Routes passing all rules.
2. Relax one rule at a time if too few exist.
3. Clearly label every bent rule and how far it went over.

---

## 6. Transit Coverage & Honest Data Approach

| Source | What It Provides | Key Caveat |
| :--- | :--- | :--- |
| TransJakarta Static GTFS (CC BY 4.0) | 95 TJ bus lines + 98 Mikrotrans lines, 6,738 road stops | Schedules & routes, not live GPS |
| OpenStreetMap / OpenFreeMap / Valhalla & OSRM | Basemap, 9 rail lines, HD road snapping (70,032 vertices), plus **62,633** OSM & **4,428** merged place/street/*gang* rows (`java-270101.osm.pbf`) | Static road & POI snapshot |
| Overture Maps Places (`2026-12-16.0`, CC0/CDLA-Permissive-2.0) | **133,627** Overture + **4,428** merged Jakarta POIs/offices/malls/landmarks inside `jakarta_places.db` | Static snapshot (no live hours/reviews/closures) |
| Zenodo v2 Jakarta Traffic (ODbL 1.0) | Cleaned historical segment delays (Mar 2025 – Mar 2026) | **83.1%** TJ bus / **64.1%** Mikrotrans match (`<=100m`, length-weighted); East JKT blind spots |
| TomTom Traffic Index 2025 Jakarta | Normalized dimensionless 7×24 ratios only | Shape reference, not live traffic |
| BMKG Open Data & CAP Nowcast | 44-kecamatan weather + DKI-only storm alerts | Direct browser CORS blocked; full live fetch works via Rust server (Vercel) |
| PetaBencana.id | Jakarta flood zones (`admin=ID-JK`) | Filtered to `<=24h` freshness |

In-app copy keeps time and fare values as **honest ranges**, never pretending to show live vehicle tracking or exact ride-hailing quotes.

---

## 7. Key Edge Cases & Failure Modes

| Situation | Expected Behavior |
| :--- | :--- |
| Point A or B far from transit | Suggest Gojek/Grab bridge leg (if allowed) or closest stop + walk distance. |
| Strict rules match 0 routes | Trigger fallback ladder and label exact relaxed rules. |
| Late night after rail/feeders close | Check operating hours; highlight 24-hour BRT corridors or ride-hailing. |
| Stale upstream flood polygon | Drop any PetaBencana feature older than 24 hours so resolved floods clear automatically. |
| Upstream weather/flood API down or CORS-blocked | Degrade gracefully to historical DipML estimates (`History only`) without blocking route planning. |
| Gojek / Grab app missing | Copy destination stop name cleanly with a short tip. |
| Phone holds old cached app version | Service worker auto-updates (`skipWaiting` + `clientsClaim` + `controllerchange` single reload) with `no-cache` app-shell headers. |
| Report a Problem submitted | Saved to SQLite locally (or Turso in cloud once configured). |

---

## 8. Non-Functional Requirements

- **Bilingual (`EN` / `ID`):** Full natural translation across UI, route notes, weather labels, notices, and fallback messages.
- **Privacy & Zero Friction:** No signup/login; preferences & recent trips stay local.
- **Mobile-first & Accessible:** One-handed layout tested down to 320px/390px, `prefers-reduced-motion` support on weather animations, clean caching for 4G networks.
- **Honesty:** Ranges for ETAs, *ojol* fares, and Mikrotrans waits; transparent coverage notes.

---

## 9. Out of Scope (Still Excluded)

- Live GPS tracking of buses, trains, or Mikrotrans.
- Live Gojek / Grab price quotes or in-app ride booking.
- Payment-card optimization inside route search, ticket purchasing, or QR checkout.
- Greater Jakarta suburbs outside Core DKI Jakarta (Bogor, Depok, Tangerang, Bekasi).
- Live crowd density sensors or community chat.
- User accounts, login, or cross-device sync.
- Native iOS App Store / Google Play apps (PWA only).
- Ads, subscriptions, paid APIs, or monetization.

*(Note: `data/jakarta_kecamatan.json` covers all 44 DKI Jakarta kecamatan; the 2 Kepulauan Seribu island districts are excluded from mainland transit/vote validation.)*

---

## 10. Technical Stack & Hosting (Shipped)

| Layer | Choice | Role |
| :--- | :--- | :--- |
| **Frontend** | React 19 + Vite 8 + TypeScript + Tailwind CSS v4 + Framer Motion + react-i18next + vite-plugin-pwa | Installable bilingual PWA, planner UI, animated weather canvas, offline parity engine |
| **Map** | MapLibre GL v6 + OpenFreeMap tiles | Crisp light/dark vector basemap with HD road-snapped lines |
| **Backend & Routing** | **100% Rust** (`Axum` + `tokio` + `serde` + `reqwest`) | Single-binary API, in-memory routing + DipML engine, read-only SQLite FTS5 place search (`jakarta-fts5-v1`), 44-kecamatan BMKG/CAP/PetaBencana cache, `POST /api/weather-votes` quorum |
| **Report Storage** | Local SQLite (`rusqlite` WAL) / Cloud **Turso** (Hrana v2 HTTP pipeline) | Stores mistake reports without extra Rust crates |
| **Primary Hosting** | **Vercel Hobby** (`sin1` Singapore, [Dockerfile.vercel](Dockerfile.vercel)) | Single-container full-stack app at `https://dipjkt.vercel.app` (auto-deploys from `main`; fetches `places-db-v1` `21.89 MiB` `.db.gz` at build time) |
| **Static Fallback** | **GitHub Pages** ([.github/workflows/pages.yml](.github/workflows/pages.yml)) | Client-side Layer 1-only fallback at `https://stockfishz.github.io/DipJKT/` (`--base=/DipJKT/`, no backend FTS5 DB) |

> [!NOTE]
> **Honest Place Search Limits (vs Google Maps):**
> Layer 2 search (`jakarta-fts5-v1`, **200,688** mainland DKI rows in `60.06 MiB` SQLite FTS5 fetched at Docker build time from release `places-db-v1`) covers streets, *gang*, *kelurahan*, malls, campuses, offices, and POIs at `$0` — with **0 MB** added to the browser PWA bundle. Remaining gaps versus Google Maps:
> - **Static snapshot, not live listings:** No live opening hours, phone numbers, photos, reviews, or same-day openings/closures (updates require rebuilding `places-db-v1`).
> - **Informal names & house numbers:** Unmapped *gang* dead-ends, street house numbers, and niche nicknames can still miss — drop a map pin for exact coordinates.
> - **Static GitHub Pages fallback:** Runs Layer 1 only (`curated-layer1-v2`, **6,308** indexed entries) without the Rust FTS5 database.

---

## 11. Shipped Milestones & Remaining Open Items

### Shipped (v1.0 → v1.3)
1. Core map-first PWA, bilingual `EN`/`ID`, preferences, 1-tap conditions, Mistake Reports.
2. Full Core DKI network expansion (`202` lines, `6,807` stops, `70,032` HD road-snapped vertices).
3. 100% Rust `Axum` backend with full Rust↔TS routing parity and Turso HTTP support (`73/73` tests: `59` unit + `14` integration).
4. **DipML Path B** historical traffic model (`data/dipml_traffic.json`, `154.8 KB`) + departure clock/picker.
5. **44-kecamatan BMKG weather** (`data/jakarta_kecamatan.json`), **strict DKI-only CAP alerts**, **24h-filtered PetaBencana floods**, animated `WeatherAtmosphere` (with LRU cache), auto-opened `LiveWeatherCard`, level-baseline `RouteConditionsStrip`, condition-over-preference priority, GoCar/GrabCar preference on live/voted rain, and branded Gojek/Grab handoff buttons.
6. **Calm Arrival Home** (`Lets Dip! →` gated FLIP morph over label-free frosted map).
7. **Weather confirmation & `$0` voting backend** (`POST /api/weather-votes`, `30 min` TTL, `>=3`/`60%` quorum, `floodZones` decoupled from `dry` votes & toggle), 3-tier **Route Steps** pinning + inline notice, **`"Include rain delays"`**, **Two-Track `Settings2` Prefs icon**, retired `Raining` chip, and removed Tutorial tab *(3D Sculta tutorial prototypes retained strictly locally in gitignored `_prototypes/tutorial-3d/`)*.
8. Vercel single-container deployment (`sin1`) + PWA auto-update (`no-cache` app shell; `sw.js` deduplicated to **19 unique precache entries**).
9. **Jakarta-wide 2-layer place search** (`curated-layer1-v2` + `jakarta-fts5-v1`): **6,308** indexed Layer 1 entries (`54` curated + `6,212` deduplicated stop clusters from `6,807` stops + `42` mainland *kecamatan*; **57/57** Rust↔TS parity) + **200,688** OSM/Overture read-only FTS5 places (`60.06 MiB` `.db` / `21.89 MiB` `.db.gz` fetched from release `places-db-v1` inside `Dockerfile.vercel`), `norm` + `canon` tokenization (`isPureDistrict` single-kota protection), EN/ID abbreviation & district aliases, Damerau-Levenshtein OSA typo tolerance, `Sbr.` → `Across` / `Seberang` display expansion, and full ARIA combobox keyboard navigation. Hybrid `57`-query benchmark: Cold `P50 12.34 ms / P95 22.40 ms`, Warm `P50 12.84 ms / P95 21.27 ms` (Layer 1 fallback `P50 9.13 ms / P95 14.99 ms`).

### Open Items
- **Turso cloud DB activation:** Add `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN` in Vercel env vars so mistake reports persist across container cold starts (currently ephemeral `/tmp/dipjkt.db`).
- **Place search freshness & limits (vs Google Maps):** Static OSM+Overture snapshot — schedule periodic `places-db-v1` rebuilds; live hours, reviews, house numbers, and informal nicknames remain out of scope on `$0` open data (map pin drop covers exact spots).
- **Later (v2+ ideas):** Jabodetabek suburb expansion, live vehicle feeds if stable free APIs emerge, shareable route links, and minor mobile polish (legend spacing on narrow 320px/390px viewports, optional `© OpenStreetMap` label alongside `OpenFreeMap ©`).
