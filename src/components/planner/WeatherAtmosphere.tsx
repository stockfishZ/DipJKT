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

export function resolveJakartaHour(
  observedAt: string | null | undefined,
  fetchedAt: string | null | undefined,
): number {
  // 1) Prefer weather observedAt (supports "YYYY-MM-DD HH:MM:SS" local WIB, "+07:00", or "Z")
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
  // 2) Fallback to server fetchedAt UTC -> WIB
  if (fetchedAt) {
    const parsed = Date.parse(fetchedAt);
    if (Number.isFinite(parsed)) {
      const shifted = new Date(parsed + 7 * 3600 * 1000);
      return shifted.getUTCHours() + shifted.getUTCMinutes() / 60;
    }
  }
  // 3) Fallback to live clock in UTC+7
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

  if (code === 0 || code === 1 || text.includes('clear') || text.includes('sunny') || text.includes('cerah')) {
    return isNight ? 'clear_night' : 'clear_day';
  }

  return isNight ? 'cloudy_night' : 'cloudy_day';
}

interface CloudPalette {
  shadowRgb: string;
  midRgb: string;
  litRgb: string;
  rimRgb: string;
  shadowAlpha: number;
  litAlpha: number;
}

/**
 * Generates an organic volumetric cloud bank offscreen using multi-pass soft Gaussian puffs
 * (shadow base -> mid body -> sunlit crown -> whisper rim light) so clouds look natural & dimensional.
 */
function buildCloudSprite(
  seed: number,
  width: number,
  height: number,
  palette: CloudPalette,
  puffsCount: number,
  sunBiasX: number,
): HTMLCanvasElement {
  const c = document.createElement('canvas');
  c.width = width;
  c.height = height;
  const ctx = c.getContext('2d');
  if (!ctx) return c;

  const rand = mulberry32(seed);
  const puffs: Array<{ x: number; y: number; rx: number; ry: number; lift: number }> = [];

  for (let i = 0; i < puffsCount; i++) {
    const u = i / Math.max(1, puffsCount - 1);
    const bell = Math.sin(u * Math.PI); // taller toward center, softer taper at edges
    const x = width * (0.14 + u * 0.72 + (rand() - 0.5) * 0.14);
    const baseLine = height * 0.68;
    const lift = bell * (0.35 + rand() * 0.65);
    const y = baseLine - lift * height * 0.34 + (rand() - 0.5) * height * 0.08;
    const rx = width * (0.09 + bell * 0.08 + rand() * 0.06);
    const ry = height * (0.16 + bell * 0.18 + rand() * 0.1);
    puffs.push({ x, y, rx, ry, lift });
  }

  const drawPuff = (
    px: number,
    py: number,
    rx: number,
    ry: number,
    rgb: string,
    alpha: number,
  ) => {
    ctx.save();
    ctx.translate(px, py);
    ctx.scale(1, ry / Math.max(1, rx));
    const g = ctx.createRadialGradient(0, 0, rx * 0.04, 0, 0, rx);
    g.addColorStop(0, `rgba(${rgb}, ${alpha})`);
    g.addColorStop(0.45, `rgba(${rgb}, ${alpha * 0.62})`);
    g.addColorStop(0.78, `rgba(${rgb}, ${alpha * 0.18})`);
    g.addColorStop(1, `rgba(${rgb}, 0)`);
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(0, 0, rx, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  };

  // Pass 1: Cool heavy underbelly shadow
  for (const p of puffs) {
    drawPuff(p.x, p.y + height * 0.11, p.rx * 1.08, p.ry * 0.85, palette.shadowRgb, palette.shadowAlpha);
  }

  // Pass 2: Volumetric mid-body
  for (const p of puffs) {
    drawPuff(p.x, p.y + height * 0.03, p.rx * 1.02, p.ry * 0.94, palette.midRgb, palette.litAlpha * 0.72);
  }

  // Pass 3: Sunlit billowing crown shifted toward light source
  for (const p of puffs) {
    if (p.lift < 0.25) continue;
    drawPuff(
      p.x + sunBiasX * p.rx * 0.26,
      p.y - height * 0.065,
      p.rx * 0.86,
      p.ry * 0.78,
      palette.litRgb,
      palette.litAlpha * (0.45 + p.lift * 0.52),
    );
  }

  // Pass 4: Whisper-thin bright top rim catchlight
  for (const p of puffs) {
    if (p.lift < 0.52) continue;
    drawPuff(
      p.x + sunBiasX * p.rx * 0.34,
      p.y - height * 0.12,
      p.rx * 0.56,
      p.ry * 0.42,
      palette.rimRgb,
      palette.litAlpha * 0.58,
    );
  }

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

  // Soft outer moonlight corona
  const halo = ctx.createRadialGradient(cx, cy, r * 0.4, cx, cy, size * 0.49);
  halo.addColorStop(0, 'rgba(224, 240, 255, 0.34)');
  halo.addColorStop(0.42, 'rgba(186, 214, 246, 0.12)');
  halo.addColorStop(1, 'rgba(148, 185, 232, 0)');
  ctx.fillStyle = halo;
  ctx.beginPath();
  ctx.arc(cx, cy, size * 0.49, 0, Math.PI * 2);
  ctx.fill();

  // Offscreen crescent mask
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

interface CloudInstance {
  sprite: HTMLCanvasElement;
  x: number;
  y: number;
  w: number;
  h: number;
  speed: number;
  alpha: number;
}

interface RainStreak {
  x: number;
  y: number;
  len: number;
  speed: number;
  alpha: number;
  width: number;
  layer: 0 | 1 | 2;
}

interface GlassDrop {
  x: number;
  y: number;
  rx: number;
  ry: number;
  opacity: number;
  seed: number;
}

interface SlidingDrop {
  x: number;
  y: number;
  r: number;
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

  // Subtle curved bottom contact shadow on glass
  ctx.fillStyle = `rgba(4, 10, 20, ${0.34 * opacity})`;
  ctx.beginPath();
  ctx.ellipse(rx * 0.22, ry * 0.34, rx * 1.05, ry * 0.94, 0, 0, Math.PI * 2);
  ctx.fill();

  // Droplet outer shape (slightly pear/teardrop weighted lower)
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

  // Inner bright refracted lower crescent (mimics inverted sky bounce)
  const bounce = ctx.createRadialGradient(0, ry * 0.45, 0, 0, ry * 0.42, rx * 0.72);
  bounce.addColorStop(0, `rgba(232, 246, 255, ${0.55 * opacity})`);
  bounce.addColorStop(1, 'rgba(232, 246, 255, 0)');
  ctx.fillStyle = bounce;
  ctx.beginPath();
  ctx.ellipse(0, ry * 0.36, rx * 0.66, ry * 0.4, 0, 0, Math.PI * 2);
  ctx.fill();

  // Hairline glass edge rim
  ctx.strokeStyle = `rgba(255, 255, 255, ${0.24 * opacity})`;
  ctx.lineWidth = Math.max(0.6, rx * 0.08);
  ctx.beginPath();
  ctx.ellipse(0, 0, rx * 0.96, ry * 0.96, 0, 0, Math.PI * 2);
  ctx.stroke();

  // Primary glossy upper-left specular dot
  ctx.fillStyle = `rgba(255, 255, 255, ${0.9 * opacity})`;
  ctx.beginPath();
  ctx.ellipse(-rx * 0.34, -ry * 0.34, Math.max(0.9, rx * 0.24), Math.max(0.75, ry * 0.17), -0.45, 0, Math.PI * 2);
  ctx.fill();

  // Secondary micro catchlight
  ctx.fillStyle = `rgba(255, 255, 255, ${0.42 * opacity})`;
  ctx.beginPath();
  ctx.arc(rx * 0.3, ry * 0.42, Math.max(0.55, rx * 0.11), 0, Math.PI * 2);
  ctx.fill();

  ctx.restore();
}

export function WeatherAtmosphere({ mood, className = '' }: WeatherAtmosphereProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const reducedMotion =
      typeof window !== 'undefined' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    let rafId: number | null = null;
    let width = 310;
    let height = 340;
    let dpr = 1;

    let clouds: CloudInstance[] = [];
    let raindrops: RainStreak[] = [];
    let staticDrops: GlassDrop[] = [];
    let slidingDrops: SlidingDrop[] = [];
    let stars: StarPoint[] = [];
    let moonSprite: HTMLCanvasElement | null = null;

    const isRainMood =
      mood === 'rain' || mood === 'heavy_rain' || mood === 'thunderstorm' || mood === 'rain_night';
    const isHeavy = mood === 'heavy_rain' || mood === 'thunderstorm';
    const isNightRain = mood === 'rain_night';

    const buildSceneAssets = () => {
      const rand = mulberry32(
        mood.split('').reduce((acc, ch) => acc * 31 + ch.charCodeAt(0), 1337),
      );
      clouds = [];
      raindrops = [];
      staticDrops = [];
      slidingDrops = [];
      stars = [];
      moonSprite = null;

      if (mood === 'clear_day') {
        // Sparse, whisper-light high cirrus wisps low so the sunlit cerulean sky stays open
        const cirrusPal: CloudPalette = {
          shadowRgb: '154, 206, 238',
          midRgb: '226, 242, 255',
          litRgb: '255, 250, 238',
          rimRgb: '255, 255, 255',
          shadowAlpha: 0.06,
          litAlpha: 0.2,
        };
        clouds.push(
          {
            sprite: buildCloudSprite(101, 280, 56, cirrusPal, 14, 0.8),
            x: width * -0.16,
            y: height * 0.62,
            w: width * 0.82,
            h: 36,
            speed: 5.0,
            alpha: 0.45,
          },
          {
            sprite: buildCloudSprite(202, 230, 44, cirrusPal, 12, 0.85),
            x: width * 0.42,
            y: height * 0.76,
            w: width * 0.68,
            h: 28,
            speed: 3.6,
            alpha: 0.36,
          },
        );
      } else if (mood === 'partly_cloudy_day') {
        // Unmistakable sculpted cumulus formations with bright silver crowns & cool blue-grey bases
        const palFar: CloudPalette = {
          shadowRgb: '98, 134, 170',
          midRgb: '198, 218, 236',
          litRgb: '252, 253, 255',
          rimRgb: '255, 255, 255',
          shadowAlpha: 0.42,
          litAlpha: 0.86,
        };
        const palNear: CloudPalette = {
          shadowRgb: '78, 112, 148',
          midRgb: '186, 208, 228',
          litRgb: '255, 253, 246',
          rimRgb: '255, 255, 255',
          shadowAlpha: 0.56,
          litAlpha: 0.96,
        };
        const specs = [
          { seed: 311, x: 0.24, y: 0.16, w: 0.88, h: 128, speed: 6.0, pal: palFar, alpha: 0.92, puffs: 24 },
          { seed: 312, x: -0.18, y: 0.34, w: 0.94, h: 136, speed: 8.2, pal: palNear, alpha: 0.97, puffs: 26 },
          { seed: 313, x: 0.36, y: 0.44, w: 0.86, h: 130, speed: 9.8, pal: palNear, alpha: 0.95, puffs: 26 },
          { seed: 314, x: 0.04, y: 0.62, w: 0.98, h: 118, speed: 7.0, pal: palFar, alpha: 0.86, puffs: 22 },
        ];
        for (const s of specs) {
          clouds.push({
            sprite: buildCloudSprite(s.seed, 300, 142, s.pal, s.puffs, 0.72),
            x: width * s.x,
            y: height * s.y,
            w: width * s.w,
            h: s.h,
            speed: s.speed,
            alpha: s.alpha,
          });
        }
      } else if (mood === 'cloudy_day') {
        const palBack: CloudPalette = {
          shadowRgb: '52, 74, 98',
          midRgb: '116, 140, 162',
          litRgb: '188, 206, 222',
          rimRgb: '234, 242, 248',
          shadowAlpha: 0.42,
          litAlpha: 0.72,
        };
        const palMid: CloudPalette = {
          shadowRgb: '42, 62, 84',
          midRgb: '104, 128, 152',
          litRgb: '198, 214, 228',
          rimRgb: '240, 247, 252',
          shadowAlpha: 0.48,
          litAlpha: 0.82,
        };
        const palLow: CloudPalette = {
          shadowRgb: '34, 52, 72',
          midRgb: '82, 106, 130',
          litRgb: '164, 184, 202',
          rimRgb: '218, 232, 242',
          shadowAlpha: 0.46,
          litAlpha: 0.68,
        };
        const specs = [
          { seed: 401, x: -0.2, y: -0.1, w: 1.05, h: 140, speed: 4.2, pal: palBack, alpha: 0.88, puffs: 24 },
          { seed: 402, x: 0.36, y: -0.06, w: 0.96, h: 132, speed: 5.5, pal: palMid, alpha: 0.85, puffs: 24 },
          { seed: 403, x: -0.06, y: 0.14, w: 1.12, h: 150, speed: 7.4, pal: palMid, alpha: 0.92, puffs: 26 },
          { seed: 404, x: 0.48, y: 0.28, w: 0.95, h: 132, speed: 6.2, pal: palBack, alpha: 0.8, puffs: 22 },
          { seed: 405, x: -0.28, y: 0.38, w: 1.04, h: 142, speed: 8.8, pal: palLow, alpha: 0.86, puffs: 24 },
          { seed: 406, x: 0.18, y: 0.56, w: 1.08, h: 136, speed: 6.8, pal: palLow, alpha: 0.78, puffs: 22 },
        ];
        for (const s of specs) {
          clouds.push({
            sprite: buildCloudSprite(s.seed, 300, 140, s.pal, s.puffs, 0.55),
            x: width * s.x,
            y: height * s.y,
            w: width * s.w,
            h: s.h,
            speed: s.speed,
            alpha: s.alpha,
          });
        }
      } else if (isRainMood) {
        const darkPal: CloudPalette =
          mood === 'thunderstorm'
            ? {
                shadowRgb: '12, 18, 28',
                midRgb: '34, 48, 66',
                litRgb: '72, 92, 114',
                rimRgb: '132, 160, 186',
                shadowAlpha: 0.62,
                litAlpha: 0.8,
              }
            : {
                shadowRgb: '18, 30, 46',
                midRgb: '48, 68, 92',
                litRgb: '98, 124, 148',
                rimRgb: '164, 192, 214',
                shadowAlpha: 0.56,
                litAlpha: 0.78,
              };
        const specs = [
          { seed: 501, x: -0.22, y: -0.12, w: 1.15, h: 142, speed: 9, puffs: 26 },
          { seed: 502, x: 0.35, y: -0.08, w: 1.05, h: 138, speed: 12, puffs: 24 },
          { seed: 503, x: -0.08, y: 0.1, w: 1.12, h: 132, speed: 14.5, puffs: 26 },
          { seed: 504, x: 0.25, y: 0.26, w: 0.96, h: 120, speed: 10.5, puffs: 22 },
        ];
        for (const s of specs) {
          clouds.push({
            sprite: buildCloudSprite(s.seed, 300, 136, darkPal, s.puffs, 0.25),
            x: width * s.x,
            y: height * s.y,
            w: width * s.w,
            h: s.h,
            speed: s.speed,
            alpha: 0.88,
          });
        }

        // Multi-depth weaving angled rain streaks
        const count = isHeavy ? 112 : 68;
        for (let i = 0; i < count; i++) {
          const r = rand();
          const layer: 0 | 1 | 2 = r < 0.48 ? 0 : r < 0.84 ? 1 : 2;
          raindrops.push({
            x: rand() * (width + 120) - 60,
            y: rand() * (height + 80) - 40,
            len: layer === 0 ? 12 + rand() * 10 : layer === 1 ? 20 + rand() * 14 : 30 + rand() * 18,
            speed:
              (isHeavy ? 1.25 : 0.95) *
              (layer === 0 ? 220 + rand() * 90 : layer === 1 ? 370 + rand() * 120 : 530 + rand() * 150),
            alpha:
              layer === 0
                ? 0.14 + rand() * 0.12
                : layer === 1
                  ? 0.28 + rand() * 0.18
                  : 0.18 + rand() * 0.14,
            width: layer === 0 ? 0.7 : layer === 1 ? 1.1 : 1.7,
            layer,
          });
        }

        // Glossy glass water droplets clinging to edges/perimeter (keeps center digits razor-sharp)
        const dropCount = isHeavy ? 28 : 20;
        for (let i = 0; i < dropCount; i++) {
          const edgePick = rand();
          let x: number;
          let y: number;
          if (edgePick < 0.38) {
            // Right edge cluster
            x = width * (0.68 + rand() * 0.29);
            y = height * (0.04 + rand() * 0.9);
          } else if (edgePick < 0.62) {
            // Left rim subtle cluster
            x = width * (0.02 + rand() * 0.16);
            y = height * (0.05 + rand() * 0.88);
          } else if (edgePick < 0.82) {
            // Top glass rim
            x = width * (0.14 + rand() * 0.8);
            y = height * (0.02 + rand() * 0.16);
          } else {
            // Lower glass rim
            x = width * (0.12 + rand() * 0.82);
            y = height * (0.8 + rand() * 0.18);
          }
          const rx = 2.0 + rand() * (isHeavy ? 4.4 : 3.2);
          staticDrops.push({
            x,
            y,
            rx,
            ry: rx * (1.06 + rand() * 0.22),
            opacity: 0.68 + rand() * 0.32,
            seed: rand() * 100,
          });
        }

        // Slow gravity-driven sliding droplets leaving thin wet condensation trails
        const slideCount = isHeavy ? 5 : 3;
        for (let i = 0; i < slideCount; i++) {
          slidingDrops.push({
            x: i % 2 === 0 ? width * (0.72 + rand() * 0.22) : width * (0.06 + rand() * 0.12),
            y: rand() * height * 0.85,
            r: 2.8 + rand() * 1.8,
            speed: 11 + rand() * 13,
            wobblePhase: rand() * Math.PI * 2,
            trail: [],
          });
        }
      } else if (mood === 'clear_night' || mood === 'cloudy_night') {
        moonSprite = buildMoonSprite(128);
        const starCount = mood === 'clear_night' ? 36 : 16;
        const tints = ['#ffffff', '#e6f0ff', '#fff4dc', '#cfe2ff'];
        for (let i = 0; i < starCount; i++) {
          const isHeroStar = mood === 'clear_night' && i < 8;
          stars.push({
            x: rand() * width,
            y: rand() * height * (mood === 'clear_night' ? 0.72 : 0.48),
            r: isHeroStar ? 1.45 + rand() * 0.55 : 0.6 + rand() * 0.95,
            baseAlpha: isHeroStar ? 0.78 + rand() * 0.22 : 0.3 + rand() * 0.52,
            phase: rand() * Math.PI * 2,
            speed: isHeroStar ? 0.7 + rand() * 1.1 : 0.9 + rand() * 1.9,
            tint: tints[Math.floor(rand() * tints.length)],
          });
        }

        if (mood === 'cloudy_night') {
          const nightPal: CloudPalette = {
            shadowRgb: '12, 22, 36',
            midRgb: '34, 52, 76',
            litRgb: '92, 118, 148',
            rimRgb: '164, 192, 222',
            shadowAlpha: 0.54,
            litAlpha: 0.72,
          };
          const specs = [
            { seed: 601, x: -0.18, y: 0.16, w: 0.96, h: 126, speed: 4.5, puffs: 22 },
            { seed: 602, x: 0.34, y: 0.36, w: 0.98, h: 128, speed: 6.2, puffs: 22 },
            { seed: 603, x: -0.22, y: 0.56, w: 1.05, h: 134, speed: 5.2, puffs: 24 },
          ];
          for (const s of specs) {
            clouds.push({
              sprite: buildCloudSprite(s.seed, 280, 128, nightPal, s.puffs, 0.65),
              x: width * s.x,
              y: height * s.y,
              w: width * s.w,
              h: s.h,
              speed: s.speed,
              alpha: 0.84,
            });
          }
        }
      } else {
        // Offline quiet dusk mist
        const mistPal: CloudPalette = {
          shadowRgb: '44, 56, 70',
          midRgb: '82, 98, 116',
          litRgb: '142, 158, 176',
          rimRgb: '190, 204, 218',
          shadowAlpha: 0.28,
          litAlpha: 0.42,
        };
        clouds.push(
          {
            sprite: buildCloudSprite(701, 280, 120, mistPal, 18, 0.2),
            x: width * -0.15,
            y: height * 0.22,
            w: width * 1.1,
            h: 130,
            speed: 3.0,
            alpha: 0.55,
          },
          {
            sprite: buildCloudSprite(702, 280, 120, mistPal, 18, -0.2),
            x: width * 0.15,
            y: height * 0.58,
            w: width * 1.0,
            h: 120,
            speed: 2.2,
            alpha: 0.46,
          },
        );
      }
    };

    const resize = () => {
      const rect = canvas.getBoundingClientRect();
      width = Math.max(220, Math.round(rect.width || 310));
      height = Math.max(200, Math.round(rect.height || 340));
      dpr = Math.min(2, window.devicePixelRatio || 1);
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      buildSceneAssets();
    };

    const drawSkyGradient = () => {
      const g = ctx.createLinearGradient(0, 0, width * 0.2, height);
      if (mood === 'clear_day') {
        g.addColorStop(0, '#0a4891');
        g.addColorStop(0.38, '#1a70be');
        g.addColorStop(0.74, '#4ea0db');
        g.addColorStop(1, '#8cc8e6');
      } else if (mood === 'partly_cloudy_day') {
        g.addColorStop(0, '#164d86');
        g.addColorStop(0.46, '#2f76b2');
        g.addColorStop(0.84, '#6aa6d1');
        g.addColorStop(1, '#98c2df');
      } else if (mood === 'cloudy_day') {
        g.addColorStop(0, '#1a2f46');
        g.addColorStop(0.45, '#314f6c');
        g.addColorStop(0.82, '#53738d');
        g.addColorStop(1, '#6d8ca3');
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
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, width, height);
    };

    const drawSideSun = (t: number, intensity: number) => {
      // Positioned mid-upper right below header clock/close cluster so white text stays crisp
      const sx = width * 0.9;
      const sy = height * 0.3;

      ctx.save();
      ctx.globalCompositeOperation = 'screen';

      // Rich warm golden-peach atmospheric scattering across the right side
      const scatter = ctx.createRadialGradient(sx, sy, 8, sx, sy, width * 1.05);
      scatter.addColorStop(0, `rgba(255, 240, 196, ${0.64 * intensity})`);
      scatter.addColorStop(0.22, `rgba(255, 200, 128, ${0.38 * intensity})`);
      scatter.addColorStop(0.46, `rgba(255, 174, 108, ${0.18 * intensity})`);
      scatter.addColorStop(0.78, `rgba(255, 208, 152, ${0.06 * intensity})`);
      scatter.addColorStop(1, 'rgba(255, 196, 136, 0)');
      ctx.fillStyle = scatter;
      ctx.fillRect(0, 0, width, height);

      // Soft feathered volumetric sheen bands (smooth elongated elliptical washes, ZERO hard edges)
      const shafts = [
        { angle: 2.38, len: width * 1.15, thick: 82, alpha: 0.14, phase: 0.0 },
        { angle: 2.66, len: width * 1.25, thick: 112, alpha: 0.12, phase: 1.9 },
        { angle: 2.94, len: width * 1.05, thick: 92, alpha: 0.09, phase: 3.4 },
      ];
      for (const sh of shafts) {
        const wobble = Math.sin(t * 0.24 + sh.phase) * 0.03;
        const a = sh.alpha * (0.85 + 0.15 * Math.sin(t * 0.4 + sh.phase)) * intensity;
        ctx.save();
        ctx.translate(sx, sy);
        ctx.rotate(sh.angle + wobble);
        ctx.scale(1, sh.thick / sh.len);
        const wash = ctx.createRadialGradient(sh.len * 0.34, 0, sh.len * 0.02, sh.len * 0.38, 0, sh.len * 0.56);
        wash.addColorStop(0, `rgba(255, 236, 186, ${a})`);
        wash.addColorStop(0.55, `rgba(255, 214, 154, ${a * 0.35})`);
        wash.addColorStop(1, 'rgba(255, 214, 154, 0)');
        ctx.fillStyle = wash;
        ctx.beginPath();
        ctx.arc(sh.len * 0.38, 0, sh.len * 0.56, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      }

      // Soft optical lens-flare circles drifting delicately along sun diagonal
      const flarePoints = [
        { k: 0.3, r: 18, col: `rgba(255, 214, 150, ${0.1 * intensity})` },
        { k: 0.52, r: 30, col: `rgba(182, 228, 255, ${0.07 * intensity})` },
        { k: 0.72, r: 13, col: `rgba(255, 234, 190, ${0.08 * intensity})` },
      ];
      for (const fp of flarePoints) {
        const fx = sx + (width * 0.1 - sx) * fp.k;
        const fy = sy + (height * 0.86 - sy) * fp.k;
        const fg = ctx.createRadialGradient(fx, fy, 1, fx, fy, fp.r);
        fg.addColorStop(0, fp.col);
        fg.addColorStop(1, 'rgba(255, 255, 255, 0)');
        ctx.fillStyle = fg;
        ctx.beginPath();
        ctx.arc(fx, fy, fp.r, 0, Math.PI * 2);
        ctx.fill();
      }

      // Warm amber-peach solar corona + luminous core (softened so text stays readable)
      const pulse = 1 + Math.sin(t * 0.6) * 0.03;
      const core = ctx.createRadialGradient(sx, sy, 4, sx, sy, 62 * pulse);
      core.addColorStop(0, `rgba(255, 252, 232, ${0.9 * intensity})`);
      core.addColorStop(0.24, `rgba(255, 232, 174, ${0.78 * intensity})`);
      core.addColorStop(0.56, `rgba(255, 192, 114, ${0.38 * intensity})`);
      core.addColorStop(1, 'rgba(255, 172, 102, 0)');
      ctx.fillStyle = core;
      ctx.beginPath();
      ctx.arc(sx, sy, 62 * pulse, 0, Math.PI * 2);
      ctx.fill();

      ctx.restore();
    };

    const drawDiffuseTopGlow = (t: number) => {
      const gx = width * 0.82;
      const gy = height * 0.08;
      const pulse = 0.92 + 0.08 * Math.sin(t * 0.35);
      const g = ctx.createRadialGradient(gx, gy, 10, gx, gy, width * 0.72);
      g.addColorStop(0, `rgba(220, 235, 248, ${0.24 * pulse})`);
      g.addColorStop(0.45, `rgba(182, 206, 228, ${0.1 * pulse})`);
      g.addColorStop(1, 'rgba(182, 206, 228, 0)');
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, width, height);
    };

    const drawLightning = (t: number) => {
      // Calm, rare double-pulse sheet lightning inside the upper cloud deck (no harsh strobe)
      const cycle = t % 8.4;
      let flash = 0;
      if (cycle > 4.2 && cycle < 4.55) {
        flash = Math.sin(((cycle - 4.2) / 0.35) * Math.PI) * 0.3;
      } else if (cycle > 4.65 && cycle < 5.0) {
        flash = Math.sin(((cycle - 4.65) / 0.35) * Math.PI) * 0.2;
      }
      if (flash <= 0.005) return;

      const lx = width * 0.64;
      const ly = height * 0.16;
      const lg = ctx.createRadialGradient(lx, ly, 8, lx, ly, width * 0.78);
      lg.addColorStop(0, `rgba(220, 240, 255, ${flash})`);
      lg.addColorStop(0.45, `rgba(164, 204, 240, ${flash * 0.45})`);
      lg.addColorStop(1, 'rgba(164, 204, 240, 0)');
      ctx.fillStyle = lg;
      ctx.fillRect(0, 0, width, height);
    };

    const drawFrame = (t: number, dt: number) => {
      drawSkyGradient();

      if (mood === 'clear_day') {
        drawSideSun(t, 1.0);
      } else if (mood === 'partly_cloudy_day') {
        drawSideSun(t, 0.72);
      } else if (mood === 'cloudy_day') {
        drawDiffuseTopGlow(t);
      } else if (mood === 'thunderstorm' && !reducedMotion) {
        drawLightning(t);
      }

      // Twinkling stars (+ crisp subtle halo on hero stars)
      if (stars.length > 0) {
        for (const s of stars) {
          const twinkle = reducedMotion
            ? 0.9
            : 0.58 + 0.42 * Math.sin(t * s.speed + s.phase);
          if (s.r >= 1.4) {
            const sg = ctx.createRadialGradient(s.x, s.y, 0.2, s.x, s.y, s.r * 3.4);
            sg.addColorStop(0, `rgba(235, 244, 255, ${0.55 * twinkle})`);
            sg.addColorStop(1, 'rgba(235, 244, 255, 0)');
            ctx.globalAlpha = 1;
            ctx.fillStyle = sg;
            ctx.beginPath();
            ctx.arc(s.x, s.y, s.r * 3.4, 0, Math.PI * 2);
            ctx.fill();
          }
          ctx.globalAlpha = s.baseAlpha * twinkle;
          ctx.fillStyle = s.tint;
          ctx.beginPath();
          ctx.arc(s.x, s.y, s.r, 0, Math.PI * 2);
          ctx.fill();
        }
        ctx.globalAlpha = 1;
      }

      // Soft crescent moon framed cleanly in open sky below/left of clock & close cluster
      if (moonSprite) {
        const mSize = 104;
        ctx.globalAlpha = mood === 'cloudy_night' ? 0.68 : 0.96;
        ctx.drawImage(moonSprite, width * 0.78 - mSize / 2, height * 0.35 - mSize / 2, mSize, mSize);
        ctx.globalAlpha = 1;
      }

      // Drifting volumetric clouds
      for (const cl of clouds) {
        if (!reducedMotion && dt > 0) {
          cl.x += cl.speed * dt;
          if (cl.x > width + 24) cl.x = -cl.w - 20;
        }
        ctx.globalAlpha = cl.alpha;
        ctx.drawImage(cl.sprite, cl.x, cl.y, cl.w, cl.h);
      }
      ctx.globalAlpha = 1;

      // Multi-depth angled falling raindrops
      if (isRainMood && raindrops.length > 0) {
        const slopeX = isHeavy ? -0.25 : -0.19;
        ctx.lineCap = 'round';
        for (const drop of raindrops) {
          if (!reducedMotion && dt > 0) {
            drop.y += drop.speed * dt;
            drop.x += drop.speed * slopeX * dt;
            if (drop.y > height + 36 || drop.x < -50) {
              drop.y = -drop.len - Math.random() * 40;
              drop.x = Math.random() * (width + 90) - 20;
            }
          }
          const x2 = drop.x + drop.len * slopeX;
          const y2 = drop.y + drop.len;
          const rg = ctx.createLinearGradient(drop.x, drop.y, x2, y2);
          const colorRgb = isNightRain ? '202, 224, 246' : '220, 238, 255';
          rg.addColorStop(0, `rgba(${colorRgb}, 0)`);
          rg.addColorStop(0.65, `rgba(${colorRgb}, ${drop.alpha * 0.65})`);
          rg.addColorStop(1, `rgba(244, 250, 255, ${drop.alpha})`);
          ctx.strokeStyle = rg;
          ctx.lineWidth = drop.width;
          ctx.beginPath();
          ctx.moveTo(drop.x, drop.y);
          ctx.lineTo(x2, y2);
          ctx.stroke();
        }
      }

      // Glossy clinging glass droplets + slow sliding trails
      if (isRainMood && staticDrops.length > 0) {
        for (const sd of staticDrops) {
          drawGlassDroplet(ctx, sd.x, sd.y, sd.rx, sd.ry, sd.opacity, isNightRain);
        }

        for (const sl of slidingDrops) {
          if (!reducedMotion && dt > 0) {
            sl.y += sl.speed * dt;
            sl.x += Math.sin(t * 1.6 + sl.wobblePhase) * 3.2 * dt;
            sl.trail.push({ x: sl.x, y: sl.y });
            if (sl.trail.length > 26) sl.trail.shift();
            if (sl.y > height + 24) {
              sl.y = -12;
              sl.x = sl.x > width * 0.5 ? width * (0.72 + Math.random() * 0.22) : width * (0.06 + Math.random() * 0.12);
              sl.trail = [];
            }
          }

          if (sl.trail.length >= 2) {
            for (let i = 1; i < sl.trail.length; i++) {
              const p0 = sl.trail[i - 1];
              const p1 = sl.trail[i];
              const frac = i / sl.trail.length;
              ctx.strokeStyle = `rgba(224, 240, 255, ${frac * 0.26})`;
              ctx.lineWidth = Math.max(0.7, sl.r * 0.42 * frac);
              ctx.beginPath();
              ctx.moveTo(p0.x, p0.y);
              ctx.lineTo(p1.x, p1.y);
              ctx.stroke();
            }
          }

          drawGlassDroplet(ctx, sl.x, sl.y, sl.r * 0.92, sl.r * 1.24, 0.95, isNightRain);
        }
      }

      // Subtle top scrim for razor-sharp header clock/location text on every sky mood
      const topScrim = ctx.createLinearGradient(0, 0, 0, height * 0.28);
      topScrim.addColorStop(
        0,
        mood === 'clear_day' || mood === 'partly_cloudy_day'
          ? 'rgba(8, 28, 56, 0.38)'
          : 'rgba(6, 12, 24, 0.34)',
      );
      topScrim.addColorStop(1, 'rgba(6, 12, 24, 0)');
      ctx.fillStyle = topScrim;
      ctx.fillRect(0, 0, width, height * 0.28);

      // Subtle atmospheric scrim so white text stays crisp (>=4.5:1) on bright sunny & moody skies
      const scrim = ctx.createLinearGradient(0, 0, width * 0.55, height);
      if (mood === 'clear_day' || mood === 'partly_cloudy_day') {
        scrim.addColorStop(0, 'rgba(9, 34, 68, 0.3)');
        scrim.addColorStop(0.5, 'rgba(10, 34, 66, 0.12)');
        scrim.addColorStop(1, 'rgba(8, 26, 52, 0.4)');
      } else {
        scrim.addColorStop(0, 'rgba(6, 12, 24, 0.22)');
        scrim.addColorStop(0.55, 'rgba(6, 12, 24, 0.1)');
        scrim.addColorStop(1, 'rgba(6, 12, 24, 0.36)');
      }
      ctx.fillStyle = scrim;
      ctx.fillRect(0, 0, width, height);
    };

    resize();
    drawFrame(1.8, 0);

    let lastTs = performance.now();
    const startTs = lastTs;

    if (!reducedMotion) {
      const tick = (now: number) => {
        const dt = Math.min(0.05, Math.max(0, (now - lastTs) / 1000));
        lastTs = now;
        const elapsed = (now - startTs) / 1000;
        drawFrame(elapsed, dt);
        rafId = window.requestAnimationFrame(tick);
      };
      rafId = window.requestAnimationFrame(tick);
    }

    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => {
      resize();
      if (reducedMotion) drawFrame(1.8, 0);
    }) : null;
    ro?.observe(canvas);

    return () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId);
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
