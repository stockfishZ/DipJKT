# Frontend (`src/`)

React 19 + TypeScript + Tailwind CSS v4 + MapLibre GL v6 PWA. Works against the Rust API (`/api/*`) when available and mirrors routing + DipML locally for offline and static GitHub Pages fallback.

## Entry & Root Files

| File | Responsibility |
| :--- | :--- |
| `main.tsx` | Mounts React, initializes i18n, registers auto-updating service worker (`controllerchange` single-reload guard + `visibilitychange` update check). |
| `App.tsx` | Top-level state orchestration: Calm Arrival Home (`viewMode`), origin/target pins, preferences, active conditions, departure time, live context polling, `localStorage` weather votes (`dipjkt_weather_votes_v1`), 3-tier `detailRouteId` pinning, abort/sequence-guarded API-with-offline-fallback routing, drawers/modals. |
| `index.css` | Tailwind v4 styles, `linen-harbour` tokens, `Plus Jakarta Sans` hero numeral utility (`.font-num`), aurora capsule shimmer, bare search input styling (`.dip-bare-input`). |
| `types.ts` | Shared TypeScript wire types matching `backend/src/models.rs` (camelCase). |

## Folders

### `components/map/`
- `TransitMap.tsx` — MapLibre GL map rendering all 202 transit lines, stops, highlighted active route, optional flood zone overlays, pin-drop interaction, and `OpenFreeMap` attribution.
- `mapStyles.ts` — Light and dark MapLibre basemap/transit layer style builders.
- `MapControls.tsx` — Compact mode legend toggle, zoom/recenter/locate/theme buttons, and small map-source info control.

### `components/planner/`
- `SearchBar.tsx` — Side-by-side **Current → Target** capsule (`Where we at?` / `Where we dippin?`) with animated aurora prompt glow, instant Layer 1 (`curated-layer1-v2`) merged with remote Layer 2 (`jakarta-fts5-v1`, `SEARCH_LIMIT = 10`), `formatPlaceDisplayName` (`Sbr.` → `Across` in `EN` / `Seberang` in `ID`), category/`subArea`/localized-district metadata, full ARIA combobox keyboard nav (`role="combobox"`, `aria-activedescendant`, `role="option"`, `aria-selected`, `ArrowDown`/`ArrowUp`/`Enter`/`Escape`), and map-pin toggle. *(Empty focused input stays clean.)*
- `TopControls.tsx` — Single-pill header housing logo, `EN`/`ID` toggle, Preferences (Two-Track `Settings2` icon), and Report a Problem buttons. *(Tutorial tab removed.)*
- `ConditionChips.tsx` — 1-tap switches (`Heavy bags`, `In a hurry`, `Avoid crowds`; `Raining` chip retired in favor of live weather + rider votes).
- `DipmlTimePicker.tsx` — Exact live Jakarta clock (`WIB`, synced to `fetchedAt`) plus custom departure day/hour selector for DipML Path B.
- `LiveContextPill.tsx` — Trigger pill + Option A glass weather card (44-kecamatan BMKG conditions, live alerts, PetaBencana flood count, **`Include rain delays`** toggle, icon-only refresh, plus flat translucent 3-state **weather confirmation & override strip**).
- `WeatherAtmosphere.tsx` — DPR-scaled 60fps sky/weather canvas with bounded LRU cloud-deck texture cache (instant mood crossfade on vote; honors `prefers-reduced-motion`).
- `RouteList.tsx` / `RouteCard.tsx` — Ranked route cards (*Best Matches*, *Close Alternatives*, *Fallbacks*) with bold hero time/price numerals, inline weather-update banner, `1.8s` moved-up card highlight, and source-aware rain badges (`Rain (you)` / `Community rain`).
- `RouteDetail.tsx` — Expanded trip sheet featuring auto-opened compact `LiveWeatherCard`, inline `WeatherNoticeBanner` (stays pinned on Route Steps with `See options` / amber `Turn on` / quiet green ack), `RouteConditionsStrip`, step-by-step legs with inline delay notes, and branded **Open in Gojek** / **Open in Grab** buttons.
- `RouteConditionsStrip.tsx` — Horizontal trip line with level-baseline floating SVG icon/label pills above each stretch (icon-only bullet-nose MRT pill for rail; hides `"All dry"` when calm).
- `ModeBadge.tsx` — Side-profile squircle badges for all 8 modes (`ojol_moto`, `ojol_car`, `mrt`, `lrt`, `krl`, `tj`, `mikrotrans`, `walk`).

### `components/modals/`
- `PreferencesDrawer.tsx` — Saved rules (max walk, *ojol* motorcycle/car comfort, max budget, max transfers).
- `ReportModal.tsx` — 2-tap **Report a Mistake** form submitting to `POST /api/reports` (falls back gracefully when offline).

### `data/`, `engine/`, `lib/`, `i18n/`
- `data/` — Typed loaders for `../data/*.json` (`transitNetwork.ts`, `dipmlTraffic.ts`, `kecamatan.ts`) plus `places.ts` (Layer 1 parity mirror of `backend/src/places.rs`: **6,308** indexed entries — `54` curated + `6,212` deduplicated stop clusters from `6,807` stops + `42` mainland *kecamatan*, `norm` + `canon` tokens only, `isPureDistrict` single-kota protection, bidirectional EN/ID abbreviations, district aliases, Damerau-Levenshtein OSA, `* 2` / `18,10,8` scoring, `formatPlaceDisplayName`, `formatDistrictLabel`; **57/57** Rust↔TS parity).
- `engine/` — Client-side parity mirror of Rust: `router.ts` (incl. `signatureOfLegs`, `diffRouteChanges`), `dipml.ts` (`weatherOverrides` precedence + `floodZones` decoupling), `geo.ts` (tiered `ojol_car` + binary `walk` rain math). Keep every change aligned with `backend/src/`.
- `lib/` — `api.ts` (REST client incl. `submitWeatherVote` with graceful offline `null` fallback), `liveContext.ts` (BMKG/PetaBencana fallback fetcher + `24h` flood filter + optional `communityWeather`), `roadRouter.ts` (Valhalla/OSRM road-snapping helper), `storage.ts` (`localStorage` persistence incl. `dipjkt_weather_votes_v1` & anonymous `voterToken`).
- `i18n/` — `index.ts` plus `locales/en.json` and `locales/id.json` (`484/484` keys; keep in parity).

## Conventions

- Use `flex flex-col gap-*` rather than `m-0` + `space-y-*` under Tailwind v4.
- Keep asset URLs relative to Vite base so both `/` (Vercel) and `--base=/DipJKT/` (GitHub Pages) resolve cleanly; `dist/sw.js` precaches **19 unique entries** (`0` duplicates, `0` DB bytes).
- Run `npm run typecheck; npm run build` (plus `--base=/DipJKT/` build check for path/SW changes).
