import { useEffect, useRef } from 'react';

export type WeatherMood =
  | 'clear_day'
  | 'partly_cloudy_day'
  | 'cloudy_day'
  | 'rain'
  | 'heavy_rain'
  | 'thunderstorm'
  | 'clear_night'
  | 'cloudy_night'
  | 'rain_night'
  | 'offline';

export interface WeatherAtmosphereProps {
  mood: WeatherMood;
  className?: string;
  /** Pause animation loop (e.g., when hidden inside a collapsed sheet or off-screen). */
  paused?: boolean;
}

/** Deterministic PRNG so clouds, stars, and droplets always compose artfully. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function clamp01(v: number): number {
  return v <= 0 ? 0 : v >= 1 ? 1 : v;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp01((x - edge0) / Math.max(1e-6, edge1 - edge0));
  return t * t * (3 - 2 * t);
}

export function resolveJakartaHour(
  observedAt: string | null | undefined,
  fetchedAt: string | null | undefined,
): number {
  if (observedAt) {
    const raw = observedAt.trim();
    const localWibMatch = raw.match(/^\d{4}-\d{2}-\d{2}[ T](\d{2}):(\d{2})/);
    const hasTz = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(raw);
    if (localWibMatch && !hasTz) {
      return Number(localWibMatch[1]) + Number(localWibMatch[2]) / 60;
    }
    const parsed = Date.parse(raw.replace(' ', 'T'));
    if (Number.isFinite(parsed)) {
      const shifted = new Date(parsed + 7 * 3600 * 1000);
      return shifted.getUTCHours() + shifted.getUTCMinutes() / 60;
    }
  }
  if (fetchedAt) {
    const parsed = Date.parse(fetchedAt);
    if (Number.isFinite(parsed)) {
      const shifted = new Date(parsed + 7 * 3600 * 1000);
      return shifted.getUTCHours() + shifted.getUTCMinutes() / 60;
    }
  }
  const shifted = new Date(Date.now() + 7 * 3600 * 1000);
  return shifted.getUTCHours() + shifted.getUTCMinutes() / 60;
}

export function resolveWeatherMood(input: {
  available: boolean;
  weatherCode: number | null;
  condition: string;
  isRaining: boolean;
  isHeavyRain: boolean;
  jakartaHour: number;
}): WeatherMood {
  if (!input.available) return 'offline';
  const code = input.weatherCode ?? -1;
  const text = input.condition.toLowerCase();
  const isNight = input.jakartaHour < 6 || input.jakartaHour >= 18;

  if (
    code === 95 ||
    code === 96 ||
    code === 97 ||
    code === 99 ||
    text.includes('thunder') ||
    text.includes('petir') ||
    text.includes('badai') ||
    text.includes('storm')
  ) {
    return 'thunderstorm';
  }

  if (
    input.isHeavyRain ||
    code === 63 ||
    code === 65 ||
    code === 67 ||
    code === 82 ||
    text.includes('heavy rain') ||
    text.includes('hujan lebat') ||
    text.includes('deras')
  ) {
    return isNight ? 'rain_night' : 'heavy_rain';
  }

  if (
    input.isRaining ||
    [51, 53, 55, 56, 57, 60, 61, 62, 66, 80, 81].includes(code) ||
    text.includes('rain') ||
    text.includes('shower') ||
    text.includes('drizzle') ||
    text.includes('hujan') ||
    text.includes('gerimis')
  ) {
    return isNight ? 'rain_night' : 'rain';
  }

  if (code === 2 || text.includes('partly') || text.includes('cerah berawan')) {
    return isNight ? 'cloudy_night' : 'partly_cloudy_day';
  }

  if (
    code === 3 ||
    code === 4 ||
    code === 45 ||
    code === 48 ||
    text.includes('cloud') ||
    text.includes('overcast') ||
    text.includes('berawan') ||
    text.includes('mendung') ||
    text.includes('fog') ||
    text.includes('mist') ||
    text.includes('haze') ||
    text.includes('kabut')
  ) {
    return isNight ? 'cloudy_night' : 'cloudy_day';
  }

  if (
    code === 0 ||
    code === 1 ||
    text.includes('clear') ||
    text.includes('sunny') ||
    text.includes('cerah')
  ) {
    return isNight ? 'clear_night' : 'clear_day';
  }

  return isNight ? 'cloudy_night' : 'cloudy_day';
}

type Rgb = [number, number, number];

interface CloudDeckConfig {
  seed: number;
  texW: number;
  texH: number;
  /** Number of horizontal noise periods per seamless tile (integer for perfect wrap). */
  freqX: number;
  freqY: number;
  /** Multi-octave FBM roughness */
  gain: number;
  octaves: number;
  /** Domain warp strength for natural wind-swept wisps */
  warp: number;
  /** Coverage threshold [low, high] controlling clear sky vs full overcast deck */
  coverLow: number;
  coverHigh: number;
  /** Vertical fade bounds in normalized [0..1] height inside the deck */
  topFadeEnd: number;
  bottomFadeStart: number;
  /** Bottom atmospheric mist feather factor [0..1] */
  mistMix: number;
  /** Directional light offset in texels for realistic billow self-shadowing */
  lightDirX: number;
  lightDirY: number;
  shadowColor: Rgb;
  midColor: Rgb;
  litColor: Rgb;
  maxAlpha: number;
  /** Vertical draw placement & drift speed (px/sec) */
  yFrac: number;
  hFrac: number;
  speed: number;
}

/** Bounded module-level cache of generated cloud deck sprites keyed by (mood, seed, texW, texH). */
const CLOUD_DECK_CACHE_LIMIT = 24;
const cloudDeckCache = new Map<string, HTMLCanvasElement>();

/**
 * Generates a horizontally seamless, multi-octave domain-warped FBM cloud deck texture
 * with directional self-shadowing and feathered horizon mist underside.
 * Cached across mood switches so voting crossfades stay instant with zero FBM hitch.
 */
function buildSeamlessCloudDeck(cfg: CloudDeckConfig, mood: WeatherMood): HTMLCanvasElement {
  const { texW, texH } = cfg;
  const cacheKey = `${mood}:${cfg.seed}:${texW}x${texH}`;
  const cached = cloudDeckCache.get(cacheKey);
  if (cached) {
    // Refresh insertion order for simple LRU eviction.
    cloudDeckCache.delete(cacheKey);
    cloudDeckCache.set(cacheKey, cached);
    return cached;
  }

  const c = document.createElement('canvas');
  c.width = texW;
  c.height = texH;
  const ctx = c.getContext('2d');
  if (!ctx) return c;

  // Deterministic integer-keyed periodic lattice hash
  const rand = mulberry32(cfg.seed);
  const permSize = 256;
  const grid = new Float32Array(permSize * permSize);
  for (let i = 0; i < grid.length; i++) {
    grid[i] = rand();
  }

  const hashPeriodic = (ix: number, iy: number, periodX: number): number => {
    const wx = ((ix % periodX) + periodX) % periodX;
    const wy = ((iy % permSize) + permSize) % permSize;
    return grid[(wy & 255) * permSize + (wx & 255)];
  };

  const sampleValuePeriodic = (x: number, y: number, periodX: number): number => {
    const ix = Math.floor(x);
    const iy = Math.floor(y);
    const fx = x - ix;
    const fy = y - iy;
    const ux = fx * fx * (3 - 2 * fx);
    const uy = fy * fy * (3 - 2 * fy);

    const a = hashPeriodic(ix, iy, periodX);
    const b = hashPeriodic(ix + 1, iy, periodX);
    const d = hashPeriodic(ix, iy + 1, periodX);
    const e = hashPeriodic(ix + 1, iy + 1, periodX);

    const ab = a + (b - a) * ux;
    const de = d + (e - d) * ux;
    return ab + (de - ab) * uy;
  };

  const fbm = (u: number, v: number, baseFX: number, baseFY: number, seedShift: number): number => {
    let sum = 0;
    let amp = 0.52;
    let norm = 0;
    let fx = baseFX;
    let fy = baseFY;

    for (let o = 0; o < cfg.octaves; o++) {
      // Shift X only by integers so horizontal tiling remains 100% seamless
      sum +=
        amp *
        sampleValuePeriodic(
          u * fx + seedShift * 3,
          v * fy + o * 17.3 + seedShift * 5.7,
          fx,
        );
      norm += amp;
      amp *= cfg.gain;
      fx *= 2;
      fy *= 2;
    }
    return sum / norm;
  };

  // Precompute continuous warped density field for crisp directional derivative shading
  const field = new Float32Array(texW * texH);
  for (let y = 0; y < texH; y++) {
    const v = y / Math.max(1, texH - 1);
    const topEnv = smoothstep(0, cfg.topFadeEnd, v);
    const botEnv = 1 - smoothstep(cfg.bottomFadeStart, 1, v);
    // Gentle stratocumulus base lift so undersides dissolve softly instead of cutting straight
    const vertEnv = topEnv * botEnv;

    for (let x = 0; x < texW; x++) {
      const u = x / texW;
      const wx = cfg.warp > 0 ? (fbm(u, v, cfg.freqX, cfg.freqY, 1) - 0.5) * cfg.warp : 0;
      const wy = cfg.warp > 0 ? (fbm(u, v, cfg.freqX, cfg.freqY, 2) - 0.5) * cfg.warp * 0.45 : 0;
      const raw = fbm(u + wx / Math.max(1, cfg.freqX), v + wy / Math.max(1, cfg.freqY), cfg.freqX, cfg.freqY, 0);
      const shaped = smoothstep(cfg.coverLow, cfg.coverHigh, raw) * vertEnv;
      field[y * texW + x] = shaped;
    }
  }

  const img = ctx.createImageData(texW, texH);
  const data = img.data;
  const [sr, sg, sb] = cfg.shadowColor;
  const [mr, mg, mb] = cfg.midColor;
  const [lr, lg, lb] = cfg.litColor;

  for (let y = 0; y < texH; y++) {
    const v = y / Math.max(1, texH - 1);
    // Smooth height illumination: upper crowns catch soft sky light, undersides mist downward
    const heightLight = 1 - smoothstep(0.12, 0.88, v);
    const lowerMist = smoothstep(cfg.bottomFadeStart - 0.14, 1.0, v) * cfg.mistMix;

    for (let x = 0; x < texW; x++) {
      const d = field[y * texW + x];
      const idx = (y * texW + x) * 4;
      if (d <= 0.004) {
        data[idx + 3] = 0;
        continue;
      }

      // Periodic offset sample toward sun/sky light for authentic 3D billow shading
      const sx = (((x + cfg.lightDirX) % texW) + texW) % texW;
      const sy = Math.min(texH - 1, Math.max(0, y + cfg.lightDirY));
      const dLit = field[sy * texW + sx];

      const slope = clamp01(0.5 + (d - dLit) * 2.8);
      const litFactor = clamp01(heightLight * 0.58 + slope * 0.48 - lowerMist * 0.35);

      let r: number;
      let g: number;
      let b: number;
      if (litFactor < 0.5) {
        const k = litFactor * 2;
        r = sr + (mr - sr) * k;
        g = sg + (mg - sg) * k;
        b = sb + (mb - sb) * k;
      } else {
        const k = (litFactor - 0.5) * 2;
        r = mr + (lr - mr) * k;
        g = mg + (lg - mg) * k;
        b = mb + (lb - mb) * k;
      }

      // Feathered bottom alpha dissolves lower cloud edge organically into the horizon mist
      const edgeAlpha = d * (1 - lowerMist * 0.55) * cfg.maxAlpha;

      data[idx] = Math.round(r);
      data[idx + 1] = Math.round(g);
      data[idx + 2] = Math.round(b);
      data[idx + 3] = Math.round(clamp01(edgeAlpha) * 255);
    }
  }

  ctx.putImageData(img, 0, 0);
  if (cloudDeckCache.size >= CLOUD_DECK_CACHE_LIMIT) {
    const oldestKey = cloudDeckCache.keys().next().value;
    if (oldestKey !== undefined) {
      cloudDeckCache.delete(oldestKey);
    }
  }
  cloudDeckCache.set(cacheKey, c);
  return c;
}

/** Smooth crescent moon pre-rendered cleanly via destination-out masking. */
function buildMoonSprite(size: number): HTMLCanvasElement {
  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  const ctx = c.getContext('2d');
  if (!ctx) return c;

  const cx = size / 2;
  const cy = size / 2;
  const r = size * 0.29;

  const halo = ctx.createRadialGradient(cx, cy, r * 0.4, cx, cy, size * 0.49);
  halo.addColorStop(0, 'rgba(224, 240, 255, 0.34)');
  halo.addColorStop(0.42, 'rgba(186, 214, 246, 0.12)');
  halo.addColorStop(1, 'rgba(148, 185, 232, 0)');
  ctx.fillStyle = halo;
  ctx.beginPath();
  ctx.arc(cx, cy, size * 0.49, 0, Math.PI * 2);
  ctx.fill();

  const disc = document.createElement('canvas');
  disc.width = size;
  disc.height = size;
  const dctx = disc.getContext('2d');
  if (!dctx) return c;

  const moonGrad = dctx.createRadialGradient(cx - r * 0.3, cy - r * 0.25, r * 0.1, cx, cy, r);
  moonGrad.addColorStop(0, '#fffdf6');
  moonGrad.addColorStop(0.75, '#e8eef7');
  moonGrad.addColorStop(1, '#c3d2e6');
  dctx.fillStyle = moonGrad;
  dctx.beginPath();
  dctx.arc(cx, cy, r, 0, Math.PI * 2);
  dctx.fill();

  dctx.globalCompositeOperation = 'destination-out';
  dctx.beginPath();
  dctx.arc(cx - r * 0.46, cy - r * 0.22, r * 0.86, 0, Math.PI * 2);
  dctx.fill();

  ctx.drawImage(disc, 0, 0);
  return c;
}

/** Tiny reusable star-glow sprite so twinkling hero stars never allocate gradients per frame. */
function buildStarGlowSprite(size = 24): HTMLCanvasElement {
  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  const ctx = c.getContext('2d');
  if (!ctx) return c;
  const half = size / 2;
  const sg = ctx.createRadialGradient(half, half, 0.5, half, half, half);
  sg.addColorStop(0, 'rgba(235, 244, 255, 0.65)');
  sg.addColorStop(1, 'rgba(235, 244, 255, 0)');
  ctx.fillStyle = sg;
  ctx.beginPath();
  ctx.arc(half, half, half, 0, Math.PI * 2);
  ctx.fill();
  return c;
}

function drawGlassDroplet(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  rx: number,
  ry: number,
  opacity: number,
  isNight: boolean,
) {
  ctx.save();
  ctx.translate(x, y);

  ctx.fillStyle = `rgba(4, 10, 20, ${0.3 * opacity})`;
  ctx.beginPath();
  ctx.ellipse(rx * 0.2, ry * 0.32, rx * 1.04, ry * 0.92, 0, 0, Math.PI * 2);
  ctx.fill();

  const body = ctx.createRadialGradient(
    -rx * 0.2,
    -ry * 0.32,
    rx * 0.08,
    0,
    ry * 0.14,
    Math.max(rx, ry) * 1.15,
  );
  if (isNight) {
    body.addColorStop(0, `rgba(22, 38, 60, ${0.42 * opacity})`);
    body.addColorStop(0.55, `rgba(54, 84, 118, ${0.28 * opacity})`);
    body.addColorStop(0.84, `rgba(170, 208, 240, ${0.48 * opacity})`);
    body.addColorStop(1, `rgba(220, 240, 255, ${0.18 * opacity})`);
  } else {
    body.addColorStop(0, `rgba(20, 42, 68, ${0.36 * opacity})`);
    body.addColorStop(0.52, `rgba(74, 108, 138, ${0.26 * opacity})`);
    body.addColorStop(0.82, `rgba(205, 232, 252, ${0.56 * opacity})`);
    body.addColorStop(1, `rgba(240, 248, 255, ${0.22 * opacity})`);
  }

  ctx.fillStyle = body;
  ctx.beginPath();
  ctx.ellipse(0, 0, rx, ry, 0, 0, Math.PI * 2);
  ctx.fill();

  const bounce = ctx.createRadialGradient(0, ry * 0.45, 0, 0, ry * 0.42, rx * 0.72);
  bounce.addColorStop(0, `rgba(232, 246, 255, ${0.55 * opacity})`);
  bounce.addColorStop(1, 'rgba(232, 246, 255, 0)');
  ctx.fillStyle = bounce;
  ctx.beginPath();
  ctx.ellipse(0, ry * 0.36, rx * 0.66, ry * 0.4, 0, 0, Math.PI * 2);
  ctx.fill();

  ctx.strokeStyle = `rgba(255, 255, 255, ${0.24 * opacity})`;
  ctx.lineWidth = Math.max(0.6, rx * 0.08);
  ctx.beginPath();
  ctx.ellipse(0, 0, rx * 0.96, ry * 0.96, 0, 0, Math.PI * 2);
  ctx.stroke();

  ctx.fillStyle = `rgba(255, 255, 255, ${0.9 * opacity})`;
  ctx.beginPath();
  ctx.ellipse(
    -rx * 0.34,
    -ry * 0.34,
    Math.max(0.9, rx * 0.24),
    Math.max(0.75, ry * 0.17),
    -0.45,
    0,
    Math.PI * 2,
  );
  ctx.fill();

  ctx.fillStyle = `rgba(255, 255, 255, ${0.42 * opacity})`;
  ctx.beginPath();
  ctx.arc(rx * 0.3, ry * 0.42, Math.max(0.55, rx * 0.11), 0, Math.PI * 2);
  ctx.fill();

  ctx.restore();
}

function buildSlidingDropSprite(r: number, isNight: boolean): HTMLCanvasElement {
  const pad = Math.ceil(r * 2.2);
  const w = pad * 2;
  const h = pad * 2;
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d');
  if (!ctx) return c;
  drawGlassDroplet(ctx, pad, pad, r * 0.92, r * 1.24, 0.95, isNight);
  return c;
}

interface CloudDeckLayer {
  sprite: HTMLCanvasElement;
  yFrac: number;
  hFrac: number;
  speed: number;
  offsetX: number;
}

interface RainStreak {
  x: number;
  y: number;
  len: number;
  speed: number;
  layer: 0 | 1 | 2;
}

interface SlidingDrop {
  x: number;
  y: number;
  r: number;
  sprite: HTMLCanvasElement;
  speed: number;
  wobblePhase: number;
  trail: Array<{ x: number; y: number }>;
}

interface StarPoint {
  x: number;
  y: number;
  r: number;
  baseAlpha: number;
  phase: number;
  speed: number;
  tint: string;
}

export function WeatherAtmosphere({
  mood,
  className = '',
  paused = false,
}: WeatherAtmosphereProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const pausedRef = useRef(paused);
  const syncLoopRef = useRef<() => void>(() => {});
  pausedRef.current = paused;

  useEffect(() => {
    syncLoopRef.current();
  }, [paused]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const reducedMotion =
      typeof window !== 'undefined' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const isCoarsePointer =
      typeof window !== 'undefined' &&
      (window.matchMedia('(pointer: coarse)').matches || window.innerWidth < 768);
    const minFrameMs = isCoarsePointer ? 33 : 0; // ~30fps cap on mobile, 60fps desktop

    let rafId: number | null = null;
    let isIntersecting = true;
    let width = 310;
    let height = 220;
    let dpr = 1;

    // Offscreen caches — steady-state frames allocate ZERO gradients or noise
    let skyCanvas: HTMLCanvasElement | null = null;
    let scrimCanvas: HTMLCanvasElement | null = null;
    let staticDropsCanvas: HTMLCanvasElement | null = null;
    let moonSprite: HTMLCanvasElement | null = null;
    let starGlowSprite: HTMLCanvasElement | null = null;

    let cloudDecks: CloudDeckLayer[] = [];
    let raindrops: RainStreak[] = [];
    let slidingDrops: SlidingDrop[] = [];
    let stars: StarPoint[] = [];

    const isRainMood =
      mood === 'rain' || mood === 'heavy_rain' || mood === 'thunderstorm' || mood === 'rain_night';
    const isHeavy = mood === 'heavy_rain' || mood === 'thunderstorm';
    const isNightRain = mood === 'rain_night';

    const buildCloudDecksForMood = () => {
      // High-res seamless tileable decks (~2x card height), preserving natural 3.2:1..3.8:1 aspect
      const texW = isCoarsePointer ? 480 : 600;
      const texH = isCoarsePointer ? 152 : 192;

      const makeDeck = (cfg: CloudDeckConfig, initialPhaseFrac: number): CloudDeckLayer => {
        const sprite = buildSeamlessCloudDeck(cfg, mood);
        return {
          sprite,
          yFrac: cfg.yFrac,
          hFrac: cfg.hFrac,
          speed: cfg.speed,
          offsetX: initialPhaseFrac,
        };
      };

      if (mood === 'clear_day') {
        cloudDecks = [
          makeDeck(
            {
              seed: 1011,
              texW,
              texH: Math.round(texH * 0.65),
              freqX: 4,
              freqY: 2,
              gain: 0.48,
              octaves: 4,
              warp: 0.9,
              coverLow: 0.56,
              coverHigh: 0.84,
              topFadeEnd: 0.35,
              bottomFadeStart: 0.62,
              mistMix: 0.65,
              lightDirX: 5,
              lightDirY: -3,
              shadowColor: [148, 200, 236],
              midColor: [216, 238, 252],
              litColor: [255, 250, 240],
              maxAlpha: 0.3,
              yFrac: 0.46,
              hFrac: 0.52,
              speed: 4.0,
            },
            0.12,
          ),
        ];
      } else if (mood === 'partly_cloudy_day') {
        cloudDecks = [
          // High wispy background veil
          makeDeck(
            {
              seed: 3101,
              texW,
              texH,
              freqX: 4,
              freqY: 2,
              gain: 0.5,
              octaves: 4,
              warp: 0.72,
              coverLow: 0.5,
              coverHigh: 0.8,
              topFadeEnd: 0.32,
              bottomFadeStart: 0.68,
              mistMix: 0.7,
              lightDirX: 6,
              lightDirY: -4,
              shadowColor: [122, 160, 196],
              midColor: [198, 218, 236],
              litColor: [244, 247, 251],
              maxAlpha: 0.46,
              yFrac: -0.02,
              hFrac: 0.78,
              speed: 4.2,
            },
            0.35,
          ),
          // Soft sculptural foreground fair-weather cumulus veil (open blue sky breaks through)
          makeDeck(
            {
              seed: 3207,
              texW,
              texH,
              freqX: 3,
              freqY: 2,
              gain: 0.54,
              octaves: 5,
              warp: 0.62,
              coverLow: 0.49,
              coverHigh: 0.76,
              topFadeEnd: 0.3,
              bottomFadeStart: 0.62,
              mistMix: 0.8,
              lightDirX: 7,
              lightDirY: -5,
              shadowColor: [106, 144, 180],
              midColor: [192, 212, 232],
              litColor: [248, 250, 253],
              maxAlpha: 0.66,
              yFrac: 0.2,
              hFrac: 0.88,
              speed: 7.4,
            },
            0.08,
          ),
        ];
      } else if (mood === 'cloudy_day') {
        // Apple-Weather-style cohesive layered stratocumulus overcast — subtle contrast for crisp white UI
        cloudDecks = [
          makeDeck(
            {
              seed: 4103,
              texW,
              texH,
              freqX: 3,
              freqY: 2,
              gain: 0.52,
              octaves: 5,
              warp: 0.75,
              coverLow: 0.32,
              coverHigh: 0.78,
              topFadeEnd: 0.24,
              bottomFadeStart: 0.58,
              mistMix: 0.88,
              lightDirX: 6,
              lightDirY: -5,
              shadowColor: [64, 88, 114],
              midColor: [104, 128, 152],
              litColor: [152, 174, 194],
              maxAlpha: 0.64,
              yFrac: -0.1,
              hFrac: 0.94,
              speed: 4.0,
            },
            0.22,
          ),
          makeDeck(
            {
              seed: 4219,
              texW,
              texH,
              freqX: 4,
              freqY: 2,
              gain: 0.54,
              octaves: 5,
              warp: 0.64,
              coverLow: 0.39,
              coverHigh: 0.79,
              topFadeEnd: 0.3,
              bottomFadeStart: 0.56,
              mistMix: 0.92,
              lightDirX: 7,
              lightDirY: -5,
              shadowColor: [56, 78, 102],
              midColor: [98, 122, 146],
              litColor: [164, 184, 202],
              maxAlpha: 0.58,
              yFrac: 0.14,
              hFrac: 0.92,
              speed: 6.8,
            },
            0.61,
          ),
          makeDeck(
            {
              seed: 4337,
              texW,
              texH,
              freqX: 5,
              freqY: 2,
              gain: 0.5,
              octaves: 4,
              warp: 0.8,
              coverLow: 0.44,
              coverHigh: 0.84,
              topFadeEnd: 0.38,
              bottomFadeStart: 0.5,
              mistMix: 0.95,
              lightDirX: 5,
              lightDirY: -3,
              shadowColor: [74, 98, 122],
              midColor: [112, 136, 158],
              litColor: [148, 170, 190],
              maxAlpha: 0.36,
              yFrac: 0.32,
              hFrac: 0.78,
              speed: 9.2,
            },
            0.05,
          ),
        ];
      } else if (isRainMood) {
        const isStorm = mood === 'thunderstorm';
        cloudDecks = [
          makeDeck(
            {
              seed: 5101,
              texW,
              texH,
              freqX: 3,
              freqY: 2,
              gain: 0.55,
              octaves: 5,
              warp: 0.68,
              coverLow: 0.28,
              coverHigh: 0.74,
              topFadeEnd: 0.2,
              bottomFadeStart: 0.56,
              mistMix: 0.9,
              lightDirX: 4,
              lightDirY: -5,
              shadowColor: isStorm ? [14, 22, 34] : [22, 36, 54],
              midColor: isStorm ? [32, 46, 64] : [46, 66, 88],
              litColor: isStorm ? [62, 82, 104] : [88, 112, 136],
              maxAlpha: 0.72,
              yFrac: -0.14,
              hFrac: 0.96,
              speed: 8.5,
            },
            0.18,
          ),
          makeDeck(
            {
              seed: 5223,
              texW,
              texH,
              freqX: 4,
              freqY: 2,
              gain: 0.53,
              octaves: 5,
              warp: 0.74,
              coverLow: 0.36,
              coverHigh: 0.78,
              topFadeEnd: 0.28,
              bottomFadeStart: 0.54,
              mistMix: 0.94,
              lightDirX: 5,
              lightDirY: -4,
              shadowColor: isStorm ? [10, 18, 28] : [18, 30, 46],
              midColor: isStorm ? [28, 42, 60] : [42, 60, 82],
              litColor: isStorm ? [54, 74, 96] : [82, 108, 132],
              maxAlpha: 0.62,
              yFrac: 0.08,
              hFrac: 0.9,
              speed: 13.5,
            },
            0.54,
          ),
        ];
      } else if (mood === 'cloudy_night') {
        cloudDecks = [
          makeDeck(
            {
              seed: 6109,
              texW,
              texH,
              freqX: 3,
              freqY: 2,
              gain: 0.52,
              octaves: 5,
              warp: 0.72,
              coverLow: 0.4,
              coverHigh: 0.78,
              topFadeEnd: 0.28,
              bottomFadeStart: 0.6,
              mistMix: 0.88,
              lightDirX: 6,
              lightDirY: -4,
              shadowColor: [14, 26, 44],
              midColor: [36, 56, 82],
              litColor: [84, 110, 140],
              maxAlpha: 0.62,
              yFrac: 0.02,
              hFrac: 0.86,
              speed: 4.5,
            },
            0.25,
          ),
          makeDeck(
            {
              seed: 6229,
              texW,
              texH,
              freqX: 4,
              freqY: 2,
              gain: 0.52,
              octaves: 4,
              warp: 0.76,
              coverLow: 0.45,
              coverHigh: 0.82,
              topFadeEnd: 0.34,
              bottomFadeStart: 0.56,
              mistMix: 0.92,
              lightDirX: 5,
              lightDirY: -3,
              shadowColor: [12, 22, 38],
              midColor: [32, 50, 74],
              litColor: [74, 98, 126],
              maxAlpha: 0.46,
              yFrac: 0.26,
              hFrac: 0.8,
              speed: 6.8,
            },
            0.68,
          ),
        ];
      } else if (mood === 'offline') {
        cloudDecks = [
          makeDeck(
            {
              seed: 7103,
              texW,
              texH,
              freqX: 3,
              freqY: 2,
              gain: 0.48,
              octaves: 4,
              warp: 0.85,
              coverLow: 0.38,
              coverHigh: 0.82,
              topFadeEnd: 0.3,
              bottomFadeStart: 0.58,
              mistMix: 0.92,
              lightDirX: 4,
              lightDirY: -3,
              shadowColor: [44, 56, 70],
              midColor: [78, 94, 112],
              litColor: [122, 138, 156],
              maxAlpha: 0.42,
              yFrac: 0.08,
              hFrac: 0.9,
              speed: 2.8,
            },
            0.1,
          ),
        ];
      } else {
        cloudDecks = [];
      }
    };

    const buildCachedBackdrops = () => {
      const sky = document.createElement('canvas');
      sky.width = Math.round(width * dpr);
      sky.height = Math.round(height * dpr);
      const sctx = sky.getContext('2d');
      if (sctx) {
        sctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        const g = sctx.createLinearGradient(0, 0, width * 0.16, height);
        if (mood === 'clear_day') {
          g.addColorStop(0, '#0a4891');
          g.addColorStop(0.38, '#1a70be');
          g.addColorStop(0.74, '#4ea0db');
          g.addColorStop(1, '#8cc8e6');
        } else if (mood === 'partly_cloudy_day') {
          g.addColorStop(0, '#164b84');
          g.addColorStop(0.46, '#2d73ae');
          g.addColorStop(0.84, '#629ec9');
          g.addColorStop(1, '#8db9d8');
        } else if (mood === 'cloudy_day') {
          // Harmonious cool overcast sky so feathered cloud undersides dissolve naturally
          g.addColorStop(0, '#2c445e');
          g.addColorStop(0.42, '#415d79');
          g.addColorStop(0.78, '#5a7892');
          g.addColorStop(1, '#718da4');
        } else if (mood === 'thunderstorm') {
          g.addColorStop(0, '#0b1320');
          g.addColorStop(0.45, '#162436');
          g.addColorStop(1, '#25394d');
        } else if (mood === 'rain_night') {
          g.addColorStop(0, '#09111d');
          g.addColorStop(0.5, '#132234');
          g.addColorStop(1, '#1e354b');
        } else if (isRainMood) {
          g.addColorStop(0, '#122032');
          g.addColorStop(0.48, '#1e364f');
          g.addColorStop(1, '#314f6a');
        } else if (mood === 'clear_night') {
          g.addColorStop(0, '#060e1c');
          g.addColorStop(0.48, '#0f203b');
          g.addColorStop(1, '#1c365a');
        } else if (mood === 'cloudy_night') {
          g.addColorStop(0, '#0b1628');
          g.addColorStop(0.52, '#182b44');
          g.addColorStop(1, '#28405c');
        } else {
          g.addColorStop(0, '#2a3747');
          g.addColorStop(0.55, '#3d4f62');
          g.addColorStop(1, '#54677a');
        }
        sctx.fillStyle = g;
        sctx.fillRect(0, 0, width, height);

        // Soft continuous low atmospheric mist band uniting cloud undersides with the sky
        if (
          mood === 'cloudy_day' ||
          mood === 'partly_cloudy_day' ||
          mood === 'cloudy_night' ||
          isRainMood
        ) {
          const mist = sctx.createLinearGradient(0, height * 0.44, 0, height);
          if (mood === 'cloudy_day') {
            mist.addColorStop(0, 'rgba(116, 144, 168, 0)');
            mist.addColorStop(0.55, 'rgba(116, 144, 168, 0.24)');
            mist.addColorStop(1, 'rgba(104, 130, 154, 0.42)');
          } else if (mood === 'partly_cloudy_day') {
            mist.addColorStop(0, 'rgba(162, 202, 232, 0)');
            mist.addColorStop(1, 'rgba(162, 202, 232, 0.26)');
          } else if (mood === 'cloudy_night') {
            mist.addColorStop(0, 'rgba(42, 68, 98, 0)');
            mist.addColorStop(1, 'rgba(42, 68, 98, 0.34)');
          } else {
            mist.addColorStop(0, 'rgba(44, 72, 98, 0)');
            mist.addColorStop(1, 'rgba(44, 72, 98, 0.28)');
          }
          sctx.fillStyle = mist;
          sctx.fillRect(0, height * 0.44, width, height * 0.56);
        }
      }
      skyCanvas = sky;

      // Pre-render top & diagonal readability scrims once
      const scrim = document.createElement('canvas');
      scrim.width = Math.round(width * dpr);
      scrim.height = Math.round(height * dpr);
      const sc = scrim.getContext('2d');
      if (sc) {
        sc.setTransform(dpr, 0, 0, dpr, 0, 0);
        const topScrim = sc.createLinearGradient(0, 0, 0, height * 0.34);
        topScrim.addColorStop(
          0,
          mood === 'clear_day' || mood === 'partly_cloudy_day'
            ? 'rgba(8, 28, 56, 0.34)'
            : 'rgba(8, 16, 28, 0.3)',
        );
        topScrim.addColorStop(1, 'rgba(6, 12, 24, 0)');
        sc.fillStyle = topScrim;
        sc.fillRect(0, 0, width, height * 0.34);

        const bodyScrim = sc.createLinearGradient(0, 0, width * 0.65, height);
        if (mood === 'clear_day' || mood === 'partly_cloudy_day') {
          bodyScrim.addColorStop(0, 'rgba(9, 34, 68, 0.28)');
          bodyScrim.addColorStop(0.5, 'rgba(10, 34, 66, 0.08)');
          bodyScrim.addColorStop(1, 'rgba(8, 26, 52, 0.34)');
        } else if (mood === 'cloudy_day') {
          bodyScrim.addColorStop(0, 'rgba(18, 30, 44, 0.28)');
          bodyScrim.addColorStop(0.55, 'rgba(18, 30, 44, 0.08)');
          bodyScrim.addColorStop(1, 'rgba(18, 30, 44, 0.26)');
        } else {
          bodyScrim.addColorStop(0, 'rgba(6, 12, 24, 0.22)');
          bodyScrim.addColorStop(0.55, 'rgba(6, 12, 24, 0.08)');
          bodyScrim.addColorStop(1, 'rgba(6, 12, 24, 0.34)');
        }
        sc.fillStyle = bodyScrim;
        sc.fillRect(0, 0, width, height);
      }
      scrimCanvas = scrim;
    };

    const buildSceneAssets = (rebuildClouds: boolean) => {
      const rand = mulberry32(
        mood.split('').reduce((acc, ch) => acc * 31 + ch.charCodeAt(0), 1337),
      );
      raindrops = [];
      slidingDrops = [];
      stars = [];
      staticDropsCanvas = null;
      moonSprite = null;
      starGlowSprite = null;

      buildCachedBackdrops();
      if (rebuildClouds || cloudDecks.length === 0) {
        buildCloudDecksForMood();
      }

      const refH = Math.min(height, 260);
      const wideFactor = Math.max(1, width / Math.max(220, refH * 1.45));

      if (isRainMood) {
        const densityScale = Math.min(1.6, Math.max(0.75, (width * height) / (310 * 260)));
        const count = Math.round((isHeavy ? 96 : 58) * (isCoarsePointer ? 0.72 : 1) * densityScale);
        for (let i = 0; i < count; i++) {
          const r = rand();
          const layer: 0 | 1 | 2 = r < 0.48 ? 0 : r < 0.84 ? 1 : 2;
          raindrops.push({
            x: rand() * (width + 120) - 60,
            y: rand() * (height + 80) - 40,
            len: layer === 0 ? 11 + rand() * 9 : layer === 1 ? 18 + rand() * 12 : 26 + rand() * 14,
            speed:
              (isHeavy ? 1.25 : 0.95) *
              (layer === 0 ? 220 + rand() * 80 : layer === 1 ? 360 + rand() * 110 : 510 + rand() * 130),
            layer,
          });
        }

        const dropsLayer = document.createElement('canvas');
        dropsLayer.width = Math.round(width * dpr);
        dropsLayer.height = Math.round(height * dpr);
        const dctx = dropsLayer.getContext('2d');
        if (dctx) {
          dctx.setTransform(dpr, 0, 0, dpr, 0, 0);
          const dropCount = Math.round((isHeavy ? 22 : 15) * (isCoarsePointer ? 0.75 : 1));
          for (let i = 0; i < dropCount; i++) {
            const edgePick = rand();
            let x: number;
            let y: number;
            if (edgePick < 0.36) {
              x = width * (0.72 + rand() * 0.26);
              y = height * (0.06 + rand() * 0.88);
            } else if (edgePick < 0.62) {
              x = width * (0.02 + rand() * 0.14);
              y = height * (0.06 + rand() * 0.88);
            } else if (edgePick < 0.82) {
              x = width * (0.14 + rand() * 0.76);
              y = height * (0.03 + rand() * 0.15);
            } else {
              x = width * (0.12 + rand() * 0.78);
              y = height * (0.82 + rand() * 0.16);
            }
            const rx = 2.0 + rand() * (isHeavy ? 3.8 : 2.9);
            drawGlassDroplet(dctx, x, y, rx, rx * (1.06 + rand() * 0.2), 0.64 + rand() * 0.32, isNightRain);
          }
        }
        staticDropsCanvas = dropsLayer;

        const slideCount = isHeavy ? (isCoarsePointer ? 3 : 5) : isCoarsePointer ? 2 : 3;
        const dropSprites = [
          buildSlidingDropSprite(3.0, isNightRain),
          buildSlidingDropSprite(3.8, isNightRain),
          buildSlidingDropSprite(4.4, isNightRain),
        ];
        for (let i = 0; i < slideCount; i++) {
          const r = 3.0 + (i % 3) * 0.7;
          slidingDrops.push({
            x: i % 2 === 0 ? width * (0.74 + rand() * 0.2) : width * (0.05 + rand() * 0.1),
            y: rand() * height * 0.85,
            r,
            sprite: dropSprites[i % dropSprites.length],
            speed: 11 + rand() * 13,
            wobblePhase: rand() * Math.PI * 2,
            trail: [],
          });
        }
      } else if (mood === 'clear_night' || mood === 'cloudy_night') {
        moonSprite = buildMoonSprite(128);
        starGlowSprite = buildStarGlowSprite(24);
        const starBase = mood === 'clear_night' ? 36 : 16;
        const starCount = Math.round(starBase * Math.min(1.6, Math.max(0.85, wideFactor * 0.85)));
        const tints = ['#ffffff', '#e6f0ff', '#fff4dc', '#cfe2ff'];
        for (let i = 0; i < starCount; i++) {
          const isHeroStar = mood === 'clear_night' && i < 8;
          stars.push({
            x: rand() * width,
            y: rand() * height * (mood === 'clear_night' ? 0.74 : 0.5),
            r: isHeroStar ? 1.45 + rand() * 0.55 : 0.6 + rand() * 0.95,
            baseAlpha: isHeroStar ? 0.78 + rand() * 0.22 : 0.3 + rand() * 0.52,
            phase: rand() * Math.PI * 2,
            speed: isHeroStar ? 0.7 + rand() * 1.1 : 0.9 + rand() * 1.9,
            tint: tints[Math.floor(rand() * tints.length)],
          });
        }
      }
    };

    const resize = (rebuildClouds = false) => {
      const rect = canvas.getBoundingClientRect();
      width = Math.max(180, Math.round(rect.width || 310));
      height = Math.max(120, Math.round(rect.height || 200));
      dpr = isCoarsePointer
        ? Math.min(1.25, window.devicePixelRatio || 1)
        : Math.min(2, window.devicePixelRatio || 1);
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      buildSceneAssets(rebuildClouds);
    };

    const drawSideSun = (t: number, intensity: number) => {
      const refScale = Math.min(width, height * 2.1);
      const sx = width - Math.min(width * 0.14, refScale * 0.26);
      const sy = height * 0.3;

      ctx.save();
      ctx.globalCompositeOperation = 'screen';

      const scatter = ctx.createRadialGradient(sx, sy, 8, sx, sy, refScale * 0.95);
      scatter.addColorStop(0, `rgba(255, 240, 196, ${0.6 * intensity})`);
      scatter.addColorStop(0.24, `rgba(255, 200, 128, ${0.34 * intensity})`);
      scatter.addColorStop(0.5, `rgba(255, 174, 108, ${0.14 * intensity})`);
      scatter.addColorStop(1, 'rgba(255, 196, 136, 0)');
      ctx.fillStyle = scatter;
      ctx.fillRect(0, 0, width, height);

      const shafts = [
        { angle: 2.38, len: refScale * 1.15, thick: refScale * 0.24, alpha: 0.13, phase: 0.0 },
        { angle: 2.66, len: refScale * 1.25, thick: refScale * 0.3, alpha: 0.11, phase: 1.9 },
      ];
      for (const sh of shafts) {
        const wobble = Math.sin(t * 0.24 + sh.phase) * 0.03;
        const a = sh.alpha * (0.85 + 0.15 * Math.sin(t * 0.4 + sh.phase)) * intensity;
        ctx.save();
        ctx.translate(sx, sy);
        ctx.rotate(sh.angle + wobble);
        ctx.scale(1, sh.thick / Math.max(1, sh.len));
        const wash = ctx.createRadialGradient(
          sh.len * 0.34,
          0,
          sh.len * 0.02,
          sh.len * 0.38,
          0,
          sh.len * 0.56,
        );
        wash.addColorStop(0, `rgba(255, 236, 186, ${a})`);
        wash.addColorStop(0.55, `rgba(255, 214, 154, ${a * 0.35})`);
        wash.addColorStop(1, 'rgba(255, 214, 154, 0)');
        ctx.fillStyle = wash;
        ctx.beginPath();
        ctx.arc(sh.len * 0.38, 0, sh.len * 0.56, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      }

      const pulse = 1 + Math.sin(t * 0.6) * 0.03;
      const coreR = Math.min(64, refScale * 0.22) * pulse;
      const core = ctx.createRadialGradient(sx, sy, 3, sx, sy, coreR);
      core.addColorStop(0, `rgba(255, 252, 232, ${0.88 * intensity})`);
      core.addColorStop(0.26, `rgba(255, 232, 174, ${0.74 * intensity})`);
      core.addColorStop(0.58, `rgba(255, 192, 114, ${0.34 * intensity})`);
      core.addColorStop(1, 'rgba(255, 172, 102, 0)');
      ctx.fillStyle = core;
      ctx.beginPath();
      ctx.arc(sx, sy, coreR, 0, Math.PI * 2);
      ctx.fill();

      ctx.restore();
    };

    const drawDiffuseTopGlow = (t: number) => {
      const refScale = Math.min(width, height * 2.1);
      const gx = width * 0.78;
      const gy = height * 0.06;
      const pulse = 0.94 + 0.06 * Math.sin(t * 0.35);
      const g = ctx.createRadialGradient(gx, gy, 10, gx, gy, refScale * 0.85);
      g.addColorStop(0, `rgba(218, 232, 246, ${0.2 * pulse})`);
      g.addColorStop(0.48, `rgba(176, 200, 222, ${0.08 * pulse})`);
      g.addColorStop(1, 'rgba(176, 200, 222, 0)');
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, width, height);
    };

    const drawLightning = (t: number) => {
      const cycle = t % 8.4;
      let flash = 0;
      if (cycle > 4.2 && cycle < 4.55) {
        flash = Math.sin(((cycle - 4.2) / 0.35) * Math.PI) * 0.28;
      } else if (cycle > 4.65 && cycle < 5.0) {
        flash = Math.sin(((cycle - 4.65) / 0.35) * Math.PI) * 0.18;
      }
      if (flash <= 0.005) return;

      const refScale = Math.min(width, height * 2.2);
      const lx = width * 0.64;
      const ly = height * 0.16;
      const lg = ctx.createRadialGradient(lx, ly, 8, lx, ly, refScale * 0.9);
      lg.addColorStop(0, `rgba(220, 240, 255, ${flash})`);
      lg.addColorStop(0.45, `rgba(164, 204, 240, ${flash * 0.45})`);
      lg.addColorStop(1, 'rgba(164, 204, 240, 0)');
      ctx.fillStyle = lg;
      ctx.fillRect(0, 0, width, height);
    };

    const drawFrame = (t: number, dt: number) => {
      if (skyCanvas) {
        ctx.drawImage(skyCanvas, 0, 0, width, height);
      }

      if (mood === 'clear_day') {
        drawSideSun(t, 1.0);
      } else if (mood === 'partly_cloudy_day') {
        drawSideSun(t, 0.72);
      } else if (mood === 'cloudy_day') {
        drawDiffuseTopGlow(t);
      } else if (mood === 'thunderstorm' && !reducedMotion) {
        drawLightning(t);
      }

      if (stars.length > 0) {
        for (const s of stars) {
          const twinkle = reducedMotion ? 0.9 : 0.58 + 0.42 * Math.sin(t * s.speed + s.phase);
          if (s.r >= 1.4 && starGlowSprite) {
            const gs = s.r * 6.8;
            ctx.globalAlpha = 0.85 * twinkle;
            ctx.drawImage(starGlowSprite, s.x - gs / 2, s.y - gs / 2, gs, gs);
          }
          ctx.globalAlpha = s.baseAlpha * twinkle;
          ctx.fillStyle = s.tint;
          ctx.beginPath();
          ctx.arc(s.x, s.y, s.r, 0, Math.PI * 2);
          ctx.fill();
        }
        ctx.globalAlpha = 1;
      }

      if (moonSprite) {
        const mSize = Math.min(104, height * 0.56);
        const mx = width - Math.min(width * 0.22, Math.max(88, mSize * 1.15));
        const my = height * 0.34;
        ctx.globalAlpha = mood === 'cloudy_night' ? 0.68 : 0.96;
        ctx.drawImage(moonSprite, mx - mSize / 2, my - mSize / 2, mSize, mSize);
        ctx.globalAlpha = 1;
      }

      // Seamless horizontally scrolling volumetric FBM cloud decks (true sprite aspect ratio!)
      for (const deck of cloudDecks) {
        const drawH = Math.max(84, height * deck.hFrac);
        const aspect = deck.sprite.width / Math.max(1, deck.sprite.height);
        const drawW = drawH * aspect;
        const drawY = height * deck.yFrac;

        if (!reducedMotion && dt > 0) {
          deck.offsetX = (deck.offsetX + (deck.speed * dt) / Math.max(1, drawW)) % 1;
        }

        let x = -deck.offsetX * drawW;
        // Slight overlap (-0.5px) prevents hairline seam between tiled repeats on fractional DPR
        while (x < width) {
          ctx.drawImage(deck.sprite, x, drawY, drawW + 0.5, drawH);
          x += drawW;
        }
      }

      if (isRainMood && raindrops.length > 0) {
        const slopeX = isHeavy ? -0.25 : -0.19;
        const rgb = isNightRain ? '202, 224, 246' : '220, 238, 255';
        const layerStyle: Array<{ w: number; tailA: number; tipA: number }> = [
          { w: 0.75, tailA: 0.08, tipA: 0.22 },
          { w: 1.15, tailA: 0.16, tipA: 0.42 },
          { w: 1.65, tailA: 0.12, tipA: 0.32 },
        ];

        ctx.lineCap = 'round';
        for (const drop of raindrops) {
          if (!reducedMotion && dt > 0) {
            drop.y += drop.speed * dt;
            drop.x += drop.speed * slopeX * dt;
            if (drop.y > height + 36 || drop.x < -50) {
              drop.y = -drop.len - Math.random() * 36;
              drop.x = Math.random() * (width + 90) - 20;
            }
          }
        }

        for (let l = 0 as 0 | 1 | 2; l <= 2; l = (l + 1) as 0 | 1 | 2) {
          const st = layerStyle[l];
          ctx.lineWidth = st.w;

          ctx.strokeStyle = `rgba(${rgb}, ${st.tailA})`;
          ctx.beginPath();
          for (const drop of raindrops) {
            if (drop.layer !== l) continue;
            ctx.moveTo(drop.x, drop.y);
            ctx.lineTo(drop.x + drop.len * slopeX * 0.55, drop.y + drop.len * 0.55);
          }
          ctx.stroke();

          ctx.strokeStyle = `rgba(244, 250, 255, ${st.tipA})`;
          ctx.beginPath();
          for (const drop of raindrops) {
            if (drop.layer !== l) continue;
            ctx.moveTo(drop.x + drop.len * slopeX * 0.5, drop.y + drop.len * 0.5);
            ctx.lineTo(drop.x + drop.len * slopeX, drop.y + drop.len);
          }
          ctx.stroke();
        }
      }

      if (isRainMood) {
        if (staticDropsCanvas) {
          ctx.drawImage(staticDropsCanvas, 0, 0, width, height);
        }

        for (const sl of slidingDrops) {
          if (!reducedMotion && dt > 0) {
            sl.y += sl.speed * dt;
            sl.x += Math.sin(t * 1.6 + sl.wobblePhase) * 3.0 * dt;
            sl.trail.push({ x: sl.x, y: sl.y });
            if (sl.trail.length > 20) sl.trail.shift();
            if (sl.y > height + 24) {
              sl.y = -12;
              sl.x =
                sl.x > width * 0.5
                  ? width * (0.74 + Math.random() * 0.2)
                  : width * (0.05 + Math.random() * 0.1);
              sl.trail = [];
            }
          }

          if (sl.trail.length >= 2) {
            ctx.strokeStyle = 'rgba(224, 240, 255, 0.2)';
            ctx.lineWidth = Math.max(0.7, sl.r * 0.34);
            ctx.beginPath();
            ctx.moveTo(sl.trail[0].x, sl.trail[0].y);
            for (let i = 1; i < sl.trail.length; i++) {
              ctx.lineTo(sl.trail[i].x, sl.trail[i].y);
            }
            ctx.stroke();
          }

          ctx.drawImage(sl.sprite, sl.x - sl.sprite.width / 2, sl.y - sl.sprite.height / 2);
        }
      }

      if (scrimCanvas) {
        ctx.drawImage(scrimCanvas, 0, 0, width, height);
      }
    };

    const canAnimate = () =>
      !reducedMotion &&
      !pausedRef.current &&
      isIntersecting &&
      (typeof document === 'undefined' || !document.hidden);

    let lastTs = performance.now();
    let lastDrawTs = lastTs;
    const startTs = lastTs;

    const tick = (now: number) => {
      rafId = null;
      if (!canAnimate()) return;

      if (minFrameMs > 0 && now - lastDrawTs < minFrameMs) {
        rafId = window.requestAnimationFrame(tick);
        return;
      }

      const dt = Math.min(0.05, Math.max(0, (now - lastTs) / 1000));
      lastTs = now;
      lastDrawTs = now;
      const elapsed = (now - startTs) / 1000;
      drawFrame(elapsed, dt);
      rafId = window.requestAnimationFrame(tick);
    };

    const syncLoop = () => {
      if (canAnimate()) {
        if (rafId === null) {
          lastTs = performance.now();
          lastDrawTs = lastTs;
          rafId = window.requestAnimationFrame(tick);
        }
      } else if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
        rafId = null;
      }
    };
    syncLoopRef.current = syncLoop;

    resize(true);
    drawFrame(1.8, 0);
    syncLoop();

    const onVisibilityChange = () => syncLoop();
    document.addEventListener('visibilitychange', onVisibilityChange);

    const io =
      typeof IntersectionObserver !== 'undefined'
        ? new IntersectionObserver(
            (entries) => {
              isIntersecting = entries.some((entry) => entry.isIntersecting);
              syncLoop();
            },
            { threshold: 0.01 },
          )
        : null;
    io?.observe(canvas);

    const ro =
      typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver(() => {
            resize(false);
            drawFrame(1.8, 0);
          })
        : null;
    ro?.observe(canvas);

    return () => {
      syncLoopRef.current = () => {};
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      io?.disconnect();
      ro?.disconnect();
    };
  }, [mood]);

  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      className={`pointer-events-none block h-full w-full ${className}`}
    />
  );
}
