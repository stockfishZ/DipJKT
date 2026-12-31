# Frontend (`src/`)

React 19 + TypeScript + Tailwind CSS v4 + MapLibre GL v6 PWA. Works against the Rust API (`/api/*`) when available and mirrors routing + DipML locally for offline and static GitHub Pages fallback.

## Entry & Root Files

| File | Responsibility |
| :--- | :--- |
| `main.tsx` | Mounts React, initializes i18n, registers auto-updating service worker (`controllerchange` single-reload guard + `visibilitychange` update check). |
| `App.tsx` | Top-level state orchestration: origin/target pins, preferences, active conditions, departure time, live context polling, API-with-offline-fallback routing, drawers/modals. |
| `index.css` | Tailwind v4 styles, `linen-harbour` tokens, `Plus Jakarta Sans` hero numeral utility (`.font-num`), aurora capsule shimmer, bare search input styling (`.dip-bare-input`). |
| `types.ts` | Shared TypeScript wire types matching `backend/src/models.rs` (camelCase). |

## Folders

### `components/map/`
- `TransitMap.tsx` — MapLibre GL map rendering all 202 transit lines, stops, highlighted active route, optional flood zone overlays, pin-drop interaction, and `OpenFreeMap` attribution.
- `mapStyles.ts` — Light and dark MapLibre basemap/transit layer style builders.
- `MapControls.tsx` — Compact mode legend toggle, zoom/recenter/locate/theme buttons, and small map-source info control.

### `components/planner/`
- `SearchBar.tsx` — Side-by-side **Current → Target** capsule with animated aurora prompt glow, landmark + stop/halte autocomplete (empty focused input stays clean), and map-pin toggle.
- `TopControls.tsx` — Single-pill header housing logo, `EN`/`ID` toggle, preferences, Commute Tutorial, and Report a Problem buttons.
- `ConditionChips.tsx` — 1-tap switches (`Raining`, `Heavy bags`, `In a hurry`, `Avoid crowds`).
- `DipmlTimePicker.tsx` — Exact live Jakarta clock (`WIB`, synced to `fetchedAt`) plus custom departure day/hour selector for DipML Path B.
- `LiveContextPill.tsx` — Trigger pill + Option A glass weather card (5-region BMKG conditions, live alerts, PetaBencana flood count, auto-rain toggle, icon-only refresh).
- `WeatherAtmosphere.tsx` — DPR-scaled 60fps sky/weather canvas (`clear_day`, `partly_cloudy_day`, `cloudy_day`, `rain`/`heavy_rain` with glass droplets & sliding trails, `thunderstorm`, night modes, `offline`; honors `prefers-reduced-motion`).
- `RouteList.tsx` / `RouteCard.tsx` — Ranked route cards (*Best Matches*, *Close Alternatives*, *Fallbacks*) with bold hero time/price numerals and broken-rule badges.
- `RouteDetail.tsx` — Expanded trip sheet featuring auto-opened compact `LiveWeatherCard`, `RouteConditionsStrip`, step-by-step legs with inline delay notes, and Gojek/Grab handoff links.
- `RouteConditionsStrip.tsx` — Horizontal trip line with staggered floating SVG icon/label pills above each stretch (icon-only bullet-nose MRT pill for rail; collapses to `Clear & dry` when calm).
- `ModeBadge.tsx` — Side-profile squircle badges for all 8 modes (`ojol_moto`, `ojol_car`, `mrt`, `lrt`, `krl`, `tj`, `mikrotrans`, `walk`).

### `components/modals/`
- `PreferencesDrawer.tsx` — Saved rules (max walk, *ojol* motorcycle/car comfort, max budget, max transfers).
- `TutorialDrawer.tsx` — Optional bilingual Commute Tutorial (modes, payment cards/QR, Mikrotrans boarding, direction tips).
- `ReportModal.tsx` — 2-tap **Report a Mistake** form submitting to `POST /api/reports` (falls back gracefully when offline).

### `data/`, `engine/`, `lib/`, `i18n/`
- `data/` — Typed loaders for `../data/*.json` (`transitNetwork.ts`, `dipmlTraffic.ts`, `places.ts`) plus bilingual tutorial cards (`tutorial.ts`).
- `engine/` — Client-side parity mirror of Rust: `router.ts`, `dipml.ts`, `geo.ts`. Keep every routing/scoring change aligned with `backend/src/`.
- `lib/` — `api.ts` (REST client with offline fallback), `liveContext.ts` (BMKG/PetaBencana fallback fetcher + `24h` flood filter), `roadRouter.ts` (Valhalla/OSRM road-snapping helper), `storage.ts` (`localStorage` persistence).
- `i18n/` — `index.ts` plus `locales/en.json` and `locales/id.json` (keep keys in parity).

## Conventions

- Use `flex flex-col gap-*` rather than `m-0` + `space-y-*` under Tailwind v4.
- Keep asset URLs relative to Vite base so both `/` (Vercel) and `--base=/DipJKT/` (GitHub Pages) resolve cleanly.
- Run `npm run typecheck; npm run build` (plus `--base=/DipJKT/` build check for path/SW changes).
