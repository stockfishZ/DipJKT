# DipJKT — Honest Review & Improvement Plan

**Reviewed:** Live website (`https://dipjkt.vercel.app/`) and project files on January 2, 2027  
**Written for:** Everyday reading — no tech background needed.

---

## Quick Report Card

| Area | Current Feel | Biggest Strength | Biggest Thing to Fix |
| :--- | :--- | :--- | :--- |
| **Usefulness** | Strong for main routes (~7.5/10), shaky for random places (~5/10) | Built around how Jakarta transit *actually* works (Mikrotrans, rain, *ojol* bridges) | Some search results drop pins in the completely wrong part of the city |
| **Look & Feel** | Very clean (~8/10) | Calm, modern design that doesn't overwhelm you on phone or desktop | On phones, the map key gets cut off behind the blurry overlay when the route panel is open |
| **Safety & Privacy** | Mostly solid, a few real gaps | No critical break-in bugs, zero sketchy third-party packages | Anyone can currently read the "Report a mistake" inbox or spam weather refreshes |
| **First-Time User Feel** | Inviting and trustworthy | Clear, honest explanations — never pretends to know live GPS or prices | On phones, tapping **Let's Dip!** pops open the route panel immediately before showing the map |

---

## What's Already Awesome (Don't Change These!)

- **Calm, uncluttered welcome screen:** It looks way nicer and more peaceful than most transit apps. Search suggestions pop up almost instantly.
- **Truly Jakarta-smart directions:** Telling riders *"No fixed pole required — wave down the Mikrotrans from the curb"* and showing which direction KRL platforms go genuinely saves confusion in real life.
- **Radical honesty:** Plain labels saying times and prices are estimates (no fake "live bus GPS"), clear explanations of why an option moved down when you turn on **Heavy bags**, and helpful time presets like Friday evening rush and Sunday morning Car Free Day.
- **Weather & flood awareness:** Storm alerts and recent flood warnings still show up even when rain delays are turned off.
- **Solid basics under the hood:** Already uses encrypted connections (`https`), doesn't store dangerous tracking clutter, and handles invalid inputs cleanly.

---

## Phase 1 — Safety & Keeping the Lights On (Do First)

These protect your users' privacy and keep your free hosting and free weather data from getting abused or shut down.

### 1. Lock the "Mistake Reports" inbox
- **What's happening now:** Anyone who knows the web address for your mistake reports can read up to the 100 latest notes users sent in — including any phone numbers, addresses, or personal details someone accidentally typed.
- **Why it matters:** If a commuter pastes their details while reporting a wrong stop, strangers could read them.
- **The fix:** Lock that inbox behind a private Vercel password (`REPORTS_ADMIN_TOKEN`) only you have, and stay locked if the password isn't set. Keep the harmless public total count visible if needed.

### 2. Remove shared community weather voting (keep personal weather override on each device)
- **What's happening now:** DipJKT lets riders confirm whether it's raining, and when 3 people agree, it updates weather and travel times for *everyone* in that area for 30 minutes. Right now, a single person pretending to be 3 people can flip the weather for everyone.
- **Why it matters:** Removing shared voting completely eliminates that prank risk without forcing riders through annoying checks.
- **The fix:** Remove shared community weather voting altogether. **Keep** each rider's personal weather confirmation and override right on their own device (for 30 minutes), so if it's actually raining where *you* stand, DipJKT immediately adjusts *your* routes without affecting anyone else.

### 3. Add a 60-second cooldown on "Refresh Weather"
- **What's happening now:** Anyone can repeatedly trigger the "force refresh weather" button, making DipJKT ask the free government weather and flood services for fresh data over and over — up to 14 requests per single click.
- **Why it matters:** If someone spams it, those free services could temporarily block DipJKT, breaking live weather for all real riders.
- **The fix:** Add a shared 60-second cooldown so repeated refreshes reuse the freshly fetched result instead of hammering the weather services.

### 4. Add basic website "seatbelts", DipJKT-only access & report spam limits
- **What's happening now:**
  - The live site is missing a few standard browser safety rules (the kind that stop other websites from framing DipJKT inside a fake page or reading its responses).
  - Any other website on the internet is currently allowed to talk to your backend.
  - There is no spam limit on submitting mistake reports, and blank notes are accepted.
- **Why it matters:** Standard safety rules reduce the chance of copycat pages, unwanted piggybacking, and spam filling up your free storage.
- **The fix:** Turn on standard browser safety rules, allow only DipJKT's own web address (`https://dipjkt.vercel.app`) to access its backend, require at least a 5-character note in mistake reports, and limit each visitor to 5 reports per 10 minutes (with a polite message if they hit the limit).

### 5. Quick behind-the-scenes housekeeping
- **What's happening now:**
  - The server container runs with higher permissions than it needs, and without cloud database keys configured, submitted mistake reports disappear whenever the server restarts.
  - A couple of small safety edges exist around external redirects, response sizes, very long search queries, and sending exact trip coordinates directly to third-party map/weather services.
- **Why it matters:** Small preventive fixes today keep future surprises painless.
- **The fix:** Run the server with minimal permissions, cap search query length, tighten external redirects and download size limits, add a short 1-line privacy note explaining that outside map/weather services receive trip locations (and DipJKT has no user accounts), and note that optional cloud report storage (Turso) can be turned on whenever you want saved reports to survive server restarts.

*Note for later: Covers `REPORTS_ADMIN_TOKEN`, removing `POST /api/weather-votes` & community quorum while preserving local `dipjkt_weather_votes_v1` / `user_vote` overrides, 60s refresh cooldown + in-flight coalescing, HTTP security headers + `ALLOWED_ORIGINS=https://dipjkt.vercel.app`, bounded per-IP rate limits (`5/10m` reports + `>=5`-char note, `30/10m` context), non-root container, long-query cap, redirect/size caps, privacy note, and optional Turso persistence.*

---

## Phase 2 — Fix Wrong Map Pins & Confusing Route Info (Biggest Trust Boost)

A transit app lives or dies on trust. Fixing wrong pins and fare math gives the biggest jump in everyday usefulness.

### 6. Remove wrong places from search (with a 20+ query pin-accuracy check)
- **What's happening now:** A bunch of spots from a big imported public places list are sitting at completely wrong pins inside Jakarta:
  - Searching **`bandara soetta`** shows Terminal 2 in West Jakarta, Terminal 3 in Gambir, and another pin in South Jakarta.
  - Searching **`bogor`** pins Bogor Botanical Gardens in West Jakarta (~44 km away!). **`depok`**, **`tangerang`**, **`bekasi`**, and **`ui depok`** do the same thing.
  - Searching **`tanah abang`** includes a fake Tanah Abang Train Station in South Jakarta (~18 km off!).
  - **`grand indonesia`**, **`gandaria city`**, and **`rs cipto`** have extra duplicate pins in the wrong neighborhoods.
- **Why it matters:** Sending a real commuter to the wrong side of Jakarta once is enough for them to uninstall the app.
- **The fix:** Clean out imported places that clearly refer to outside cities or airports, filter out duplicate pins that share a famous landmark's name but sit far away from the real location, and run a **20+ query pin-accuracy check** afterward to verify every major spot lands in the right place.

### 7. Make everyday Jakarta place names work reliably
- **What's happening now:**
  - Searching **`rs fatmawati`** completely misses RSUP Fatmawati (you have to type the formal word `rsup`).
  - Searching **`blokm`** (no space) misses the main curated Blok M spot and shows a wrongly placed bus stop instead.
  - **`PIK`** (Pantai Indah Kapuk) isn't in the main curated list and shows a mismatched area label.
  - Typing **`gg`** (for *gang* / alley) brings up *Anggrek* and *Manggarai* just because those words contain the letters "gg".
  - Typos like **`bundarn hi`**, **`mangarai`**, and **`kemayran`** sometimes rank malls or smaller spots above the real station or district.
  - Searching **`stasiun manggarai`** floods the list with near-duplicates (`Stasiun`, `St.`, `Plaza`, plus nearby convenience stores and stalls).
- **Why it matters:** People type fast, drop spaces, and use everyday nicknames — search should meet them halfway.
- **The fix:** Teach search that `RS` matches `RSUP` / `RSUD`, add `blokm` and `PIK` to the main curated list, match `gg` as its own word (not stuck inside other words), boost real major stations on typos, and group duplicate station listings together.

### 8. Fix the wrong walking note & raw `"Sbr."` stop names
- **What's happening now:**
  - On a trip from Pasar Minggu to Monas, the Route Conditions strip labeled a **walking** stretch with *"Rail skips surface traffic."*
  - Search and the home screen nicely translate `"Sbr."` into **"Across"** (English) or **"Seberang"** (Indonesian), but the Route Details screen still shows raw **`"Sbr. Balai Rakyat"`** and shortens it awkwardly to **`"A·Sbr."`**.
- **Why it matters:** Contradictory labels make people wonder if the directions themselves are buggy.
- **The fix:** Show accurate walking wording on walk legs, and display **"Across"** / **"Seberang"** consistently everywhere — shortening stop names to the real name (like `A·Balai`), not `A·Sbr.`.

### 9. Make TransJakarta transfer fares & 24-hour bus notes accurate
- **What's happening now:**
  - When a route transfers from one TransJakarta bus to another, DipJKT adds the fare twice (**Rp7.000** instead of **Rp3.500**) and doesn't mention the **Rp10.000** JakLingko cap across buses and trains.
  - Only two night bus lines show the "every 20–30 minutes overnight" note, even though 15 lines are marked 24-hour (and one Mikrotrans line, `jak-47`, is marked 24-hour — worth double-checking if that's really true!).
  - Future late-night routes that run past midnight (like 10 PM to 5 AM) wouldn't be treated as open correctly, and walking transfers during heavy rain or with heavy bags aren't penalized when choosing between options.
- **Why it matters:** Showing Rp7.000 when a rider really pays Rp3.500 makes public transit look more expensive than it is.
- **The fix:** Charge connected TransJakarta transfers as one **Rp3.500** fare, add a simple note about the **Rp10.000** JakLingko cap, show the overnight note on all confirmed 24-hour lines, and account for rain/heavy bags during transfer walks.

*Note for later: Rebuilds `jakarta_places.db` filtering misplaced `overture` rows + 20+ query pin check, updates `data/places.json` and search ranking/dedup rules, fixes `Walk` condition copy and `formatPlaceDisplayName` in `RouteDetail`/`RouteConditionsStrip`, models integrated fares, and handles overnight `open > close` + rainy transfer walks in both Rust and TypeScript.*

---

## Phase 3 — Smoother Everyday Flow (Fix What Feels "Off")

Small flow bumps that came straight from using the site like a normal first-time commuter (and your live screenshots). *(Former #11 welcome-screen intro line removed — riders already know what DipJKT is for.)*

### 10. Map-first reveal + gentle one-time bottom-slider peek hint on phones
- **What's happening now:** On phones, when you pick both spots and tap **Let's Dip!**, the app moves straight into the half-open route list instead of letting you take in the map first. Meanwhile, the extra **Find routes** button feels redundant once routes calculate automatically.
- **Why it matters:** Showing the map briefly first feels calmer and confirms where you're going — and a gentle nudge teaches new riders where their route options live without blocking the view.
- **The fix:** When tapping **Let's Dip!** on phones, reveal the **map first** with a gentle, one-time bottom-slider peek hint (*"hey, you'll pick your routes here"*), keep routes loaded and ready right inside the slider, and tidy up the extra **Find routes** button. (Also fix the tiny missing apostrophe in **"Let's Dip!"**.)

### 12. Fix phone & desktop popup overlaps (from live screenshots)
- **What's happening now:**
  - On **desktop**, opening the Weather card sits directly over the condition chips and top route option instead of sitting cleanly to the side.
  - On **phones**, the Map Legend only gets blurred/covered when the route sheet is open, and needs cleaner margin and stacking order so it never clips under the top bar or behind the blurred sheet.
  - On **phones**, the results panel says **"8 route options"** twice — once right above the filter chips and again right below them.
  - On **desktop**, the side-by-side start/end boxes are a bit cramped, cutting off names early (e.g., *"Blok M / M Bloc S..."*).
- **Why it matters:** Nothing should hide behind something else or repeat itself on screen.
- **The fix:** Place the desktop Weather card cleanly to the right of the planner panel so condition chips and top routes stay visible, fix mobile Map Legend margins and stacking (only blurring/closing properly when the route sheet is open), remove the duplicate count heading on phones, and give the desktop search boxes more width.

### 13. Make weather labels crystal clear (online & offline)
- **What's happening now:**
  - A pill reading **`Rain → Dry`** doesn't clearly say whether rain will stop later or whether it means *"raining where you start, dry where you end."*
  - The **`Include rain delays`** switch glows bright blue (ON) even on a completely dry, partly cloudy evening with no note saying it's currently adding 0 minutes.
  - Behind the scenes, there's a slight mismatch between the live website and offline mode when someone turns off rain delays and then marks that it's raining (one says "Rain (you)" without actually adding rain time; the other doesn't).
- **Why it matters:** Clear weather hints help riders trust why a trip time went up or stayed the same.
- **The fix:** Label it **`Start: Rain · End: Dry`** (or equivalent in Indonesian), add a gentle *"No rain right now (+0 min)"* hint when it's dry, and make online and offline behavior match identically.

*Note for later: Updates mobile `Lets Dip!` map-first reveal with one-time slider peek hint + tidies `Find routes`, positions desktop weather popover to the right of the panel, fixes mobile legend margin/stacking (blur only when sheet is open), removes duplicate mobile count heading, widens desktop search boxes, clarifies `LiveContextPill` labels, and aligns `dipml.rs` ↔ `dipml.ts` `user_vote` + `useLiveContext: false` behavior and `geo.ts` `estimateOjolCar` default.*

---

## Phase 4 — Visual Polish & Comfort (Nice-to-Have Upgrades)

### 14. Easier to read & easier to tap on phones
- **What's happening now:**
  - White text on the bright green **Gojek** and **Grab** buttons, the white dot on the light blue rain toggle, and the white Mikrotrans badge in map popups are slightly too low-contrast (harder to read in bright outdoor sunlight).
  - A few tiny mobile controls — the map info icon, stop popup close `×` button, and little markers on the Route Conditions strip — are smaller than comfortable thumb size.
  - Keyboard users pressing `Tab` inside the Preferences, Report, or mobile search pop-ups can accidentally tab to buttons behind the pop-up instead of staying inside it.
- **The fix:** Slightly deepen the green/blue/amber shades so white text pops clearly, enlarge invisible tap padding around small phone buttons to a comfortable thumb size, and keep keyboard focus neatly inside open pop-ups.

### 15. Clean up wording, flat fares & preferences button
- **What's happening now:**
  - The Report a Mistake box shows **`Rp7.5k–7.5k`** for a flat fare instead of just **`Rp7.5k`**.
  - **Trip preferences** says *"Changes update routes right away."* at the top, yet puts a big **Save preferences** button at the bottom (which feels confusing).
  - A few older project texts still mention *"upcoming Rust routing server"* or *"full street search is not live yet"*.
  - Terms like **`GG hours`** and **`Zenodo v2`** sound cryptic to regular riders and tourists; Indonesian uses *"Gerimis"* (drizzle) in one place and *"Hujan"* (rain) in another.
- **The fix:** **Keep `Rp7.5k`** in both EN & ID (simpler to scan!), collapse identical fare ranges (`Rp7.5k–7.5k` → `Rp7.5k`), change the preferences button to **`Done`**, swap out jargon for plain words (**Odd-Even**, remove *"Zenodo v2"*), and delete outdated "coming soon" text.

### 16. Give LRT a distinct violet color & skip Dark Mode
- **What's happening now:**
  - **LRT** and **KRL** red colors look almost identical in the map legend.
  - Project notes still mention a Dark Mode map theme, even though the app intentionally stays bright and calm.
- **The fix:** Switch **LRT to violet** so it stands out immediately from red KRL lines, and **skip Dark Mode** — just clean up the stale mention in project docs so everything stays honest.

### 17. Smoother Gojek / Grab handoff
- **What's happening now:** When sending a rider to Gojek or Grab after a train leg, only the destination pin is passed (not the pickup spot). On desktop computers, clicking those buttons opens an empty blank tab with no heads-up that they're meant for phone apps.
- **The fix:** Pre-fill **both pickup and drop-off in Grab**, do best-effort pre-fill plus a quick *"Stop name copied!"* confirmation in **Gojek**, and add a tiny hint on desktop that those buttons open the Gojek/Grab mobile apps.

---

## Simple Checklist (Pick What You Want to Do Next)

You don't have to do everything at once. Just tell me a phase number (or pick specific items) whenever you're ready:

- [x] **Phase 1 — Safety & Keeping the Lights On** (items 1–5) — *Completed & verified (80/80 backend tests, clippy/fmt clean, frontend & dual-base builds pass, 484/484 EN/ID parity).*
- [x] **Phase 2 — Fix Wrong Map Pins & Route Info** (items 6–9) — *Completed & verified (86/86 backend tests, clippy/fmt clean, frontend & dual-base builds pass, places-db-v2 live with 25/25 hybrid search audit, 485/485 EN/ID parity).*
- [x] **Phase 3 — Smoother Everyday Flow** (items 10, 12, 13) — *Completed & verified (89/89 backend tests, clippy/fmt clean, frontend & dual-base builds pass, desktop 1280×800 & mobile 390×844 browser checks pass, 488/488 EN/ID parity).*
- [x] **Phase 4 — Visual Polish & Comfort** (items 14–17) — *Completed & verified (90/90 backend tests, clippy/fmt clean, frontend & dual-base builds pass, desktop 1280×800 & mobile 390×844 browser checks pass, 491/491 EN/ID parity, plus Aurora 320ms glass shimmer peek shipped).*

*Reminder: Set `REPORTS_ADMIN_TOKEN` in Vercel once all phases are done.*
