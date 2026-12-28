# DipJKT — Product Requirements Document (PRD)

**Status:** Draft v1.0 (Aligned via Product Discovery)
**Last Updated:** 2026-12-28
**Platform:** Mobile-first Web App / Installable Web App (PWA)
**Coverage (v1):** Core DKI Jakarta (Central, South, West, East, North)

---

## 1. Product Overview

### The Problem
Navigating Jakarta's public transit (*transum*) is intimidating if you don't already have the map memorized. People who want to go from Point A to Point B often don't know:
- Which stations, bus stops, or Mikrotrans loops exist near their start or destination.
- Whether they even *can* reach either point using public transit alone.
- How to realistically combine walking, Gojek/Grab (*ojol*), trains, buses, and Mikrotrans based on how they feel *right now* (carrying heavy bags, caught in the rain, tight budget, tired feet).

### The Vision
**DipJKT** plots the smartest, most practical route from A to B in Jakarta — **adapted to the person taking the trip**. Instead of giving everyone the same rigid route, DipJKT listens to what you're willing to do (walk distance, Gojek/Grab comfort, budget, number of transfers, and current trip conditions) and ranks your best options accordingly.

### Why DipJKT Instead of Google Maps?
| Gap in Google Maps | What DipJKT Does Better |
| :--- | :--- |
| Doesn't blend Gojek/Grab with public transit in one route | Suggests smart *ojol + transit* bridge legs when a stop is too far to walk |
| Treats every rider the same | Personalizes routes around walking limit, ojol/car comfort, budget, max transfers, and trip conditions (*Raining*, *Heavy bags*, *In a hurry*, *Avoid crowds*) |
| Can return dead ends or frustrating routes when preferences are strict | Always ranks alternatives clearly — from **Perfect Match** down to **Fastest Fallback (shows which rule it breaks)** |
| Misses or poorly explains Mikrotrans (JakLingko) loops | Models Mikrotrans as **directional road loops** where you can hail along the curb |
| Cluttered for quick decisions, yet overwhelming for beginners | Opens straight to a fast, clean map planner, with an optional **Commute Tutorial** button tucked out of the way |

---

## 2. Target Audience

DipJKT should be useful to anyone moving around Jakarta — newcomers, students, tourists, and daily commuters alike. To keep v1 focused and uncluttered, we **design the default screen for quick scanning** while keeping beginner help one tap away:

- **Default Experience (Quick Smart Planner):** Built for fast comparison — open the map, pick A and B, compare ranked routes at a glance (fastest, cheapest, least walking, fewest transfers).
- **Optional Beginner Help ("Commute Tutorial" button):** A quiet, clearly labeled button (not forced as a popup) explaining how Jakarta transit works — including how to board, transfer, flag a Mikrotrans, and pay with e-money/QR/JakLingko cards.

---

## 3. Core Agreed Decisions (Snapshot)

| Area | Decision |
| :--- | :--- |
| **Platform** | Mobile-first Web App / PWA (opens via link, no app store install needed; can be added to home screen) |
| **Transit Data** | Official published route lists (TransJakarta, MRT, LRT, KRL) + hand-checked gap fixes (Mikrotrans loops, shortcuts, estimated wait times) |
| **Area Covered** | Core DKI Jakarta first (Central, South, West, East, North) |
| **Transit Modes** | MRT, LRT, KRL (within core Jakarta), main TransJakarta BRT + key feeders, **plus** Mikrotrans (JakLingko) road loops |
| **Gojek / Grab Legs** | Distance-based fare range & time estimate (e.g., *"Rp10k–15k, ~8 min"*), plus a button that opens Gojek/Grab pre-filled to the stop |
| **Personalization UX** | Save preferences once (editable anytime) + quick 1-tap condition switches per trip |
| **Strict Filter Fallback** | Never hit a blank dead end — rank alternatives from best match down to efficient fallbacks, clearly labeling any broken rule |
| **Payment Info in Routes** | Out of route-planning scope (no card selector needed); general payment guidance lives inside the **Commute Tutorial** button |
| **Language** | Bilingual from day one: English & Bahasa Indonesia toggle |
| **Accounts** | No login required in v1; preferences and recent trips stay on the user's device |
| **Data Feedback** | Built-in **Report a Mistake** button so riders can flag wrong stops, closed routes, or bad wait-time estimates |
| **Tech Split** | **100% Rust** for the route-finding algorithm and all backend logic; modern lightweight web frontend for best visual polish & mobile map smoothness |

---

## 4. Core User Experience & Screens

### 4.1 Home Screen (Map-First Planner)
- **Full-screen interactive Jakarta map** showing transit lines (color-coded by mode) and nearby stops.
- **Simple "Where from → Where to" bar** supporting search by place/address, map pin drop, or current GPS location.
- **1-tap Trip Condition chips** right above or below the search bar:
  - `Raining`
  - `Heavy bags`
  - `In a hurry`
  - `Avoid crowds`
- **Quick access icons (unobtrusive):**
  - *Preferences* button (edit saved rules)
  - *Commute Tutorial* button (step-by-step beginner guide, including payment basics)
  - *Language* toggle (`EN` / `ID`)

### 4.2 Preferences Setup (Saved on Device)
Users can set these once (and tweak anytime from the main screen). Defaults are sensible so someone can search immediately without filling out a form first:

1. **Max walking distance:** e.g., 250 m / 500 m / 1 km / 1.5 km+
2. **Ride-hailing comfort:**
   - OK with motorcycle (*ojol*: GoRide / GrabBike) — On / Off
   - OK with car (GoCar / GrabCar) — On / Off
3. **Max budget per trip:** e.g., Under Rp10k / Under Rp25k / Under Rp50k / No limit
4. **Max transfers:** Direct (0) / 1 transfer / 2 transfers / Any

### 4.3 Ranked Route Results
Results are grouped and ranked **from best rule-match down to best fallback**, so the user always sees real alternatives:

1. **Best Matches** — Routes that follow *every* saved preference and active trip condition.
2. **Close Alternatives** — Routes that break **1 rule** to save major time, money, or effort (clearly tagged, e.g., *"Walks 420m instead of 250m"* or *"Costs Rp18k instead of Rp10k"*).
3. **Efficient Fallbacks** — If nothing fits cleanly, still show the most practical ways to get from A to B with clear badges showing which rules were relaxed.

Each route card shows at a glance:
- Mode sequence icons (e.g., `Walk` → `MRT` → `Mikrotrans`)
- Total estimated time range (e.g., `~32–40 min`)
- Total estimated cost range (e.g., `Rp14k–19k`)
- Total walking distance & number of transfers
- Match badge (`Fits all rules` vs. `Breaks: max walk (+170m)`)

### 4.4 Route Detail View
- **Highlighted path on the map** with zoomable step-by-step legs.
- **Plain-English instructions per leg:**
  - *Walking:* Distance, estimated minutes, simple direction.
  - *MRT / LRT / KRL / TransJakarta:* Boarding stop, line/direction name, number of stops, exit stop, estimated wait time.
  - *Mikrotrans (JakLingko):* Clear **"Hail along this side of the road"** label, direction of travel, road loop highlighted on the map, and an honest note that wait times vary more than trains.
  - *Gojek / Grab:* Distance-based fare & time range + **"Open in Gojek"** / **"Open in Grab"** button pointing to the transfer stop.
- **Report a Mistake** button right inside the route view (pre-attaches the route so the user just picks what looked wrong: wrong stop, missing route, closed entrance, way-off time/fare, or other).

### 4.5 Commute Tutorial (Optional)
- Accessed via a single button — **never forced on launch**.
- Short, scannable visual cards covering:
  - How Jakarta transit modes differ (MRT vs. LRT vs. KRL vs. TransJakarta vs. Mikrotrans).
  - How to pay (e-money cards, JakLingko card, QR/app options — explained simply in one place).
  - How to flag down and get off a Mikrotrans safely.
  - How to read platform/direction signs and avoid getting on the wrong side of the road.

---

## 5. How Personalization & Ranking Work (Plain English)

DipJKT scores every candidate route based on the user's saved preferences **plus** any active 1-tap condition switches.

### How the 1-Tap Condition Switches Adjust Routes
| Switch | How It Changes the Route |
| :--- | :--- |
| **Raining** | Strongly favors covered rail/BRT and shorter outdoor walks; avoids motorcycle *ojol* (offers car or covered transit instead); warns about open-air hail-down Mikrotrans waits. |
| **Heavy bags** | Reduces allowed walking distance; avoids tight transfers and stairs where known; favors fewer transfers and suggests GoCar/GrabCar over motorcycle *ojol*. |
| **In a hurry** | Prioritizes lowest total travel time (including wait time); allows *ojol* bridge legs if enabled to skip slow feeders; penalizes unpredictable Mikrotrans loops. |
| **Avoid crowds** | Avoids known high-transfer bottlenecks where possible; favors routes with fewer transfers or gentler alternatives (with an honest disclaimer that v1 doesn't have live crowd sensors). |

> **Honest note on conflicting switches:** If a user turns on both `Raining` and `In a hurry` while `Car` is turned off, DipJKT explains the trade-off transparently inside the route card rather than silently breaking a rule.

### Fallback Guarantee (Never Show a Blank Screen)
Instead of showing *"No routes found"*, DipJKT follows a clear ladder:
1. Find routes passing **all** rules.
2. If too few (or zero) exist, relax **one** rule at a time (e.g., slightly longer walk, one extra transfer, adding an *ojol* bridge, or slightly higher budget).
3. Always attach a plain-English label showing **exactly** which rule was bent and by how much.

---

## 6. Transit Coverage & Data Approach (v1)

### Modes Included
- **MRT Jakarta** (published stations, headways, fares)
- **LRT Jakarta / Jabodebek** (core Jakarta stations, published headways, fares)
- **KRL Commuter Line** (stations inside core DKI Jakarta borders, published routes & estimated frequencies)
- **TransJakarta** (main BRT corridors + key feeder routes)
- **Mikrotrans (JakLingko)** — modeled as **directional road loops** rather than trying to inventory every tiny informal pole:
  - Stores the loop path and **direction of travel** (critical for one-way streets in Jakarta).
  - Lets riders hop on/off near any safe spot along the loop.
  - Marks estimated wait times with a wider range/lower confidence than rail.

### How We Keep Data Practical (No Live Feeds in v1)
- Build the initial map from **official published route lists** plus **manual spot-checking** of confusing interchanges, shortcuts, and Mikrotrans loops.
- Keep route/stop data in a simple editable format so updates from **Report a Mistake** submissions can be reviewed and fixed without rewriting the app.
- Clearly display a small note in-app: *"Times & fares are estimates based on published schedules (not live tracking)."*

---

## 7. Key Edge Cases & Failure Modes

| Situation | Expected Behavior |
| :--- | :--- |
| **Point A or B is far from any transit stop** | Automatically offer a Gojek/Grab bridge leg (if allowed) or clearly show the closest stop + walk distance and explain no stop is nearby. |
| **Strict rules match 0 routes** | Trigger Fallback Ranking (Section 5) and clearly label which rule each alternative bends. |
| **One-way streets / Mikrotrans wrong side** | Always draw the loop direction arrow on the map and specify which side of the road to wait on. |
| **Late night (after MRT/KRL/feeders stop running)** | Check published operating hours; warn the user when a line is closed and suggest 24-hour options (e.g., night TransJakarta if active) or ride-hailing. |
| **User blocks location permission (GPS off)** | Work smoothly with typed search or dragging a pin on the map. |
| **Gojek / Grab app not installed** | If the deep-link fails, fall back cleanly to copying the destination stop name and showing a helpful tip. |
| **Bad or outdated route data** | Riders can flag it in 2 taps via **Report a Mistake**; flagged routes show up in a simple review list for the team to verify and patch. |

---

## 8. Non-Functional Requirements

- **Language:** Full English (`EN`) and Bahasa Indonesia (`ID`) UI toggle — all labels, tags, tutorials, and fallback messages translated naturally.
- **Privacy & Zero Friction:** No signup/login required. Saved preferences, language choice, and recent trips are stored only on the user's device.
- **Mobile-first & Fast:** Designed to load smoothly on average Indonesian mobile data (4G/spotty signal) and be comfortably usable one-handed on a phone screen.
- **Honesty & Clarity:** Always label estimates as ranges (time, *ojol* fare, Mikrotrans wait) so users never feel lied to by fake precision.

---

## 9. Strictly OUT of Scope for v1

To ship a genuinely useful first version without getting bogged down, the following are **intentionally excluded** from v1:

- Live GPS tracking of buses, trains, or Mikrotrans.
- Live Gojek / Grab price quotes or in-app ride booking.
- Payment-card optimization inside route search, ticket purchasing, or QR checkout.
- Greater Jakarta suburbs (Bogor, Depok, Tangerang, Bekasi) — core DKI Jakarta only for v1.
- Time-of-day / rush-hour traffic simulation (`Leaving at 5:30 PM` predictor).
- Live crowd density reporting or community chat.
- User accounts, cloud sync, or saved cross-device profiles.
- Native iOS App Store / Google Play apps (PWA only for v1).
- Ads, subscriptions, or monetization flows.

---

## 10. Technical Stack & Architecture

DipJKT intentionally splits the app into two parts so each side uses the best tool for the job: **all route-finding logic and backend systems run fully in Rust**, while **the phone screen uses lightweight modern web tools** optimized for clean visuals, smooth animations, and fast loading on mobile data.

### Frontend (What Users See & Tap)
| Piece | Pick | Plain-English Role | Why It Fits DipJKT |
| :--- | :--- | :--- | :--- |
| **App builder** | **React + Vite** *(TypeScript)* | Builds the screens, buttons, search bar, and installable PWA | Lighter and simpler than heavier frameworks (since Rust is already the server), so it loads fast on Jakarta 4G. |
| **Interactive map** | **MapLibre GL** | Draws the Jakarta map, color-coded transit lines, zoom/pan, and Mikrotrans direction arrows | Crisp, modern feel like Google/Apple Maps with custom light/dark themes and no surprise map bills. |
| **Map background tiles** | **OpenFreeMap** or **Carto** *(paired with MapLibre)* | Supplies the clean base map streets, parks, and water underneath transit lines | Lets the colored MRT/LRT/KRL/TransJakarta/Mikrotrans lines stand out clearly at low/zero cost. |
| **Visual polish & motion** | **Tailwind CSS + Framer Motion** | Clean styling plus smooth slide-up route cards and 1-tap toggle animations | Gives the PWA a responsive, native-app feel on phones. |
| **EN / ID switch** | **react-i18next** | Swaps every label, button, and tutorial between English & Bahasa Indonesia | Proven, easy to maintain across two languages. |

### Backend & Routing Engine (100% Rust)
| Piece | Pick | Plain-English Role | Why It Fits DipJKT |
| :--- | :--- | :--- | :--- |
| **Web server** | **Axum** | Receives A→B searches from the phone and sends ranked routes back | Popular, clean, reliable, and very fast in Rust. |
| **Route-finder engine** | **Custom Rust routing engine** | Loads Jakarta's transit network into memory and computes personalized + fallback routes | Rust holds the core-Jakarta network in memory easily, returning routes in milliseconds on modest servers. |
| **Data storage** | **Static map files + SQLite** | Transit map data lives in simple editable files; **SQLite** stores *Report a Mistake* submissions | No user accounts in v1 means no heavy database overhead—simple and cheap to operate. |

### Hosting
- **Phone screen (PWA):** **Cloudflare Pages** (free tier, fast delivery in Indonesia).
- **Rust server:** Small cloud server hosted in **Singapore** (e.g., Railway, Fly.io, or a small VPS) so responses to Jakarta users feel instant.

> [!WARNING]
> **UNSOLVED — Place Search in Jakarta:**
> MapLibre draws the map, but searching place names (typing a mall, campus, office building, landmark, or *gang* name—including typos and local nicknames) requires a separate lookup tool. **How DipJKT solves Jakarta place search reliably and cheaply is still unsolved.**
>
> Current candidates to evaluate later:
> - Free open-map search (e.g., **Photon / OpenStreetMap**) — cheap, but coverage of Indonesian *gang* names, informal names, and typos may be uneven.
> - Open-map search **plus** a hand-curated list of popular Jakarta landmarks/stations/malls.
> - A paid search service for better local accuracy (watch cost per search).
> - Relying heavily on **map pin drop** as a fallback while search quality is evaluated.

---

## 11. How We Know v1 Succeeded (Success Metrics)

Simple, practical checks before scaling beyond core Jakarta:
1. **Route Realism Test:** Pick 30–50 real A→B trips across Jakarta (easy, tricky, far-from-MRT, Mikrotrans-only) and have locals rate whether DipJKT's top 2 suggestions make real-world sense.
2. **Task Completion:** First-time testers can pick A→B, toggle a condition (e.g., *Raining*), and understand the recommended route in under 60 seconds without help.
3. **Personalization Proof:** Flipping preferences (e.g., turning off *ojol*, dropping max walk to 250 m, toggling *Heavy bags*) visibly and logically changes the ranked routes.
4. **Community Feedback Loop:** Track volume of *Report a Mistake* taps and how quickly bad stops/loops get fixed.

---

## 12. Suggested Rollout Phases

1. **Phase 1 — Small Corridor Proof (MVP Core):** Map + search + MRT, LRT, core KRL, and main TransJakarta BRT corridors with the 4 saved preferences, fallback ranking, and EN/ID toggle. Test on 30 real Jakarta trips.
2. **Phase 2 — Multimodal & Condition Switches:** Add estimated Gojek/Grab bridge legs + app handoff buttons, the 4 one-tap condition switches (*Raining, Heavy bags, In a hurry, Avoid crowds*), and the optional Commute Tutorial button.
3. **Phase 3 — Mikrotrans Loops & Feedback Loop:** Layer in directional Mikrotrans (JakLingko) road loops, late-night operating-hour warnings, and the **Report a Mistake** submission workflow.

---

## 13. Open Questions & Unsolved Decisions

### Needs Decision for v1
- **[UNSOLVED] Jakarta Place Search:** How to accurately handle searches for malls, landmarks, informal names, typos, and *gang* addresses without heavy per-search costs (see Section 10).

### For Later (v2+)
- **Expansion order:** Which Jabodetabek suburb comes first once core Jakarta is solid (e.g., Depok/Bekasi KRL commuters vs. Tangerang)?
- **Monetization:** Affiliate links with ride-hailing, subtle local partnerships near stations, or keeping it free/community-funded?
- **Live data upgrades:** Once official real-time feeds stabilize, which single mode gives the biggest jump in trust first (likely TransJakarta or KRL)?
- **Shareable routes:** Letting users copy a link to a specific route + conditions to send to a friend on WhatsApp.
