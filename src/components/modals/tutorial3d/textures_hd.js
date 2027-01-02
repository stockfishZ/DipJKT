import * as THREE from 'three';

/**
 * Deterministic procedural 2K PBR texture suite for DipJKT 3D scrollytelling.
 * Zero external CDN downloads; every texture is generated from Canvas2D.
 *
 * Color space contract:
 *  - Albedo / emissive maps: THREE.SRGBColorSpace
 *  - Bump / roughness maps:  THREE.NoColorSpace (linear)
 *  - Default anisotropy:     8
 */

let DEFAULT_ANISOTROPY = 16;

/** Sync procedural texture anisotropy to renderer.capabilities.getMaxAnisotropy(). */
export function setMaxAnisotropy(n) {
  DEFAULT_ANISOTROPY = Math.max(1, Math.min(16, Math.round(Number(n) || 8)));
}

// ---------------------------------------------------------------------------
// Deterministic noise & canvas utilities
// ---------------------------------------------------------------------------

/** Mulberry32 deterministic PRNG in [0, 1). */
export function createSeededRng(seed = 1337) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Deterministic scalar hash noise in [0, 1] for integer or float coords. */
export function seededNoise(x, y = 0, seed = 1337) {
  const xi = Math.floor(x * 1.0);
  const yi = Math.floor(y * 1.0);
  let h = Math.imul(xi, 374761393) ^ Math.imul(yi, 668265263) ^ Math.imul(seed | 0, 1442695041);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h = h ^ (h >>> 16);
  return (h >>> 0) / 4294967295;
}

function smoothstep01(t) {
  return t * t * (3 - 2 * t);
}

/** Seamless tileable 2D value noise over [0, periodX) x [0, periodY). */
function tileableNoise(x, y, periodX, periodY, seed) {
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const fx = smoothstep01(x - x0);
  const fy = smoothstep01(y - y0);

  const px0 = ((x0 % periodX) + periodX) % periodX;
  const px1 = (px0 + 1) % periodX;
  const py0 = ((y0 % periodY) + periodY) % periodY;
  const py1 = (py0 + 1) % periodY;

  const n00 = seededNoise(px0, py0, seed);
  const n10 = seededNoise(px1, py0, seed);
  const n01 = seededNoise(px0, py1, seed);
  const n11 = seededNoise(px1, py1, seed);

  const nx0 = n00 + (n10 - n00) * fx;
  const nx1 = n01 + (n11 - n01) * fx;
  return nx0 + (nx1 - nx0) * fy;
}

/** Seamless multi-octave fBM in [0, 1]. */
function tileableFbm(u, v, basePeriod, octaves, seed) {
  let sum = 0;
  let amp = 0.5;
  let norm = 0;
  let period = basePeriod;
  for (let i = 0; i < octaves; i++) {
    sum += amp * tileableNoise(u * period, v * period, period, period, seed + i * 97);
    norm += amp;
    amp *= 0.5;
    period *= 2;
  }
  return sum / norm;
}

function makeCanvas(width, height) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  return { canvas, ctx };
}

function finalizeTexture(canvas, {
  srgb = false,
  repeat = false,
  repeatX = 1,
  repeatY = 1,
  anisotropy = DEFAULT_ANISOTROPY,
  flipY = true,
} = {}) {
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  tex.anisotropy = anisotropy;
  tex.flipY = flipY;
  if (repeat) {
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.RepeatWrapping;
    tex.repeat.set(repeatX, repeatY);
  } else {
    tex.wrapS = THREE.ClampToEdgeWrapping;
    tex.wrapT = THREE.ClampToEdgeWrapping;
  }
  tex.needsUpdate = true;
  return tex;
}

function parseHexRgb(hex, fallback = [201, 207, 214]) {
  if (typeof hex !== 'string') return fallback;
  const clean = hex.trim().replace(/^#/, '');
  if (/^[0-9a-f]{3}$/i.test(clean)) {
    return [
      parseInt(clean[0] + clean[0], 16),
      parseInt(clean[1] + clean[1], 16),
      parseInt(clean[2] + clean[2], 16),
    ];
  }
  if (/^[0-9a-f]{6}$/i.test(clean)) {
    return [
      parseInt(clean.slice(0, 2), 16),
      parseInt(clean.slice(2, 4), 16),
      parseInt(clean.slice(4, 6), 16),
    ];
  }
  return fallback;
}

function clampByte(n) {
  return Math.max(0, Math.min(255, Math.round(n)));
}

/** Draws the iconic Jakarta transit double-wave circular swirl emblem. */
function drawTransitSwirl(ctx, cx, cy, r, bgColor, fgColor, { shadow = false } = {}) {
  ctx.save();
  if (shadow) {
    ctx.shadowColor = 'rgba(4, 24, 58, 0.28)';
    ctx.shadowBlur = r * 0.24;
    ctx.shadowOffsetY = r * 0.08;
  }
  ctx.fillStyle = bgColor;
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();

  // Clip inner wave ribbons cleanly to disc interior
  ctx.save();
  ctx.beginPath();
  ctx.arc(cx, cy, r * 0.96, 0, Math.PI * 2);
  ctx.clip();

  ctx.strokeStyle = fgColor;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  // Upper wave swoop
  ctx.lineWidth = r * 0.25;
  ctx.beginPath();
  ctx.moveTo(cx - r * 0.68, cy + r * 0.14);
  ctx.bezierCurveTo(
    cx - r * 0.30, cy - r * 0.62,
    cx + r * 0.02, cy + r * 0.12,
    cx + r * 0.62, cy - r * 0.36
  );
  ctx.stroke();

  // Lower wave swoop
  ctx.lineWidth = r * 0.21;
  ctx.beginPath();
  ctx.moveTo(cx - r * 0.54, cy + r * 0.56);
  ctx.bezierCurveTo(
    cx - r * 0.12, cy - r * 0.14,
    cx + r * 0.18, cy + r * 0.42,
    cx + r * 0.68, cy + r * 0.04
  );
  ctx.stroke();

  ctx.restore();
}

/** Draws minimalist NFC contactless arcs facing right from (ox, oy). */
function drawNfcGlyph(ctx, ox, oy, baseR, stepR, lineWidth, color, arcs = 4) {
  ctx.save();
  ctx.strokeStyle = color;
  ctx.lineWidth = lineWidth;
  ctx.lineCap = 'round';
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.arc(ox, oy, Math.max(2, lineWidth * 0.65), 0, Math.PI * 2);
  ctx.fill();
  for (let i = 0; i < arcs; i++) {
    const r = baseR + i * stepR;
    ctx.beginPath();
    ctx.arc(ox, oy, r, -0.58, 0.58);
    ctx.stroke();
  }
  ctx.restore();
}

// ---------------------------------------------------------------------------
// 1. Jakarta Transit Pass Smart Card PBR (1536x960)
// ---------------------------------------------------------------------------

/**
 * 1536x960 procedural PBR transit pass texture set.
 * Rounded-corner alpha clip + exact transparent destination-out cutout
 * exposing Sculta's real 3D brushed-gold EMV chip.
 *
 * Plane orientation expected in Three.js: PlaneGeometry(cardSize.w, cardSize.h)
 * rotated x = -Math.PI / 2, where +X is right and +Z is bottom of canvas.
 */
export function createCardPBR({
  chipBox = { xMin: -0.31425, xMax: -0.16975, zMin: -0.07325, zMax: 0.04525 },
  cardSize = { w: 0.856, h: 0.540 },
  cornerRadius = 0.032,
  showPaintedDigits = true,
  width = 3072,
  height = 1920,
} = {}) {
  const W = 1536;
  const H = 960;
  const cw = cardSize.w ?? 0.856;
  const ch = cardSize.h ?? 0.540;
  const cRadPx = cornerRadius != null
    ? (cornerRadius / cw) * W
    : Math.round(W * (0.032 / 0.856));
  const wxToPx = (wx) => ((wx + cw * 0.5) / cw) * W;
  const wzToPy = (wz) => ((wz + ch * 0.5) / ch) * H;

  const mapC = makeCanvas(width, height);
  const bumpC = makeCanvas(width, height);
  const roughC = makeCanvas(width, height);
  const mctx = mapC.ctx;
  const bctx = bumpC.ctx;
  const rctx = roughC.ctx;
  const sx = width / W;
  const sy = height / H;
  mctx.save(); mctx.scale(sx, sy);
  bctx.save(); bctx.scale(sx, sy);
  rctx.save(); rctx.scale(sx, sy);

  // Base neutral bump & smooth satin laminated PVC roughness (0.85 * 0.26 = ~0.22)
  bctx.fillStyle = '#808080';
  bctx.fillRect(0, 0, W, H);
  rctx.fillStyle = '#d8d8d8';
  rctx.fillRect(0, 0, W, H);

  // Rich cobalt/navy satin base gradient
  const bg = mctx.createLinearGradient(0, 0, W, H);
  bg.addColorStop(0.0, '#0a1d38');
  bg.addColorStop(0.38, '#0f3d78');
  bg.addColorStop(0.76, '#0d5cae');
  bg.addColorStop(1.0, '#08468f');
  mctx.fillStyle = bg;
  mctx.fillRect(0, 0, W, H);

  // Soft studio metallic sheen band sweeping diagonally across card
  const satin = mctx.createLinearGradient(W * 0.08, 0, W * 0.88, H);
  satin.addColorStop(0.0, 'rgba(255,255,255,0.14)');
  satin.addColorStop(0.32, 'rgba(135,206,250,0.06)');
  satin.addColorStop(0.55, 'rgba(255,255,255,0.0)');
  satin.addColorStop(0.8, 'rgba(255,255,255,0.09)');
  satin.addColorStop(1.0, 'rgba(5,16,34,0.14)');
  mctx.fillStyle = satin;
  mctx.fillRect(0, 0, W, H);

  // Subtle guilloche security wave lines (fine harmonic interference curves)
  mctx.save();
  rctx.save();
  bctx.save();
  for (let i = 0; i < 24; i++) {
    const phase = i * 0.28;
    const baseY = H * (0.20 + i * 0.032);
    const alpha = 0.038 + 0.025 * Math.sin(i * 0.55);
    mctx.strokeStyle = i % 4 === 0
      ? `rgba(125, 211, 252, ${alpha * 1.45})`
      : `rgba(255, 255, 255, ${alpha})`;
    mctx.lineWidth = i % 4 === 0 ? 1.8 : 1.15;
    mctx.beginPath();
    for (let x = 0; x <= W; x += 24) {
      const t = x / W;
      const y = baseY
        + Math.sin(t * Math.PI * 3.2 + phase) * 38
        + Math.cos(t * Math.PI * 6.4 - phase * 0.6) * 12;
      if (x === 0) mctx.moveTo(x, y);
      else mctx.lineTo(x, y);
    }
    mctx.stroke();

    // Very subtle foil roughness shimmer on every 4th guilloche line
    if (i % 4 === 0) {
      rctx.strokeStyle = '#2a2a2a';
      rctx.lineWidth = 2.0;
      rctx.beginPath();
      for (let x = 0; x <= W; x += 32) {
        const t = x / W;
        const y = baseY
          + Math.sin(t * Math.PI * 3.2 + phase) * 38
          + Math.cos(t * Math.PI * 6.4 - phase * 0.6) * 12;
        if (x === 0) rctx.moveTo(x, y);
        else rctx.lineTo(x, y);
      }
      rctx.stroke();
    }
  }
  bctx.restore();
  rctx.restore();
  mctx.restore();

  // Subtle geometric Jakarta rail interchange motif behind right third
  mctx.save();
  mctx.strokeStyle = 'rgba(255,255,255,0.10)';
  mctx.lineWidth = 10;
  mctx.lineCap = 'round';
  mctx.lineJoin = 'round';
  mctx.beginPath();
  mctx.moveTo(W * 0.56, -24);
  mctx.lineTo(W * 0.68, H * 0.36);
  mctx.lineTo(W * 0.90, H * 0.20);
  mctx.lineTo(W * 1.04, H * 0.26);
  mctx.stroke();

  mctx.strokeStyle = 'rgba(56,189,248,0.22)';
  mctx.lineWidth = 8;
  mctx.beginPath();
  mctx.arc(W * 0.80, H * 0.48, 178, 0.2, Math.PI * 1.65);
  mctx.stroke();

  for (const [nx, ny, col, nr] of [
    [0.68, 0.36, '#ffffff', 12],
    [0.90, 0.20, '#38bdf8', 11],
    [0.72, 0.64, '#fbbf24', 10],
  ]) {
    mctx.fillStyle = col;
    mctx.beginPath();
    mctx.arc(W * nx, H * ny, nr, 0, Math.PI * 2);
    mctx.fill();
  }
  mctx.restore();

  // Geometric warm amber wedge (lower-right, clear of embossed name/expiry)
  const amberGrad = mctx.createLinearGradient(W * 0.64, H * 0.68, W, H);
  amberGrad.addColorStop(0.0, '#f7b222');
  amberGrad.addColorStop(0.58, '#eb9211');
  amberGrad.addColorStop(1.0, '#c86f09');
  mctx.fillStyle = amberGrad;
  mctx.beginPath();
  mctx.moveTo(W * 0.64, H);
  mctx.lineTo(W * 0.80, H * 0.67);
  mctx.lineTo(W, H * 0.56);
  mctx.lineTo(W, H);
  mctx.closePath();
  mctx.fill();

  // Crisp bright accent rib separating cobalt field and amber wedge
  mctx.strokeStyle = '#fde68a';
  mctx.lineWidth = 6;
  mctx.beginPath();
  mctx.moveTo(W * 0.628, H);
  mctx.lineTo(W * 0.792, H * 0.658);
  mctx.lineTo(W, H * 0.546);
  mctx.stroke();

  // Compute exact EMV chip cutout pixel box matching cardSize & chipBox
  const cX0 = wxToPx(chipBox.xMin);
  const cX1 = wxToPx(chipBox.xMax);
  const cZ0 = chipBox.zMin ?? chipBox.yMin ?? -0.07325;
  const cZ1 = chipBox.zMax ?? chipBox.yMax ?? 0.04525;
  const cY0 = wzToPy(cZ0);
  const cY1 = wzToPy(cZ1);
  const chipW = Math.max(4, cX1 - cX0);
  const chipH = Math.max(4, cY1 - cY0);
  const chipR = Math.min(28, chipH * 0.14);

  // Subtle soft vignette darkening under lower-left embossed metadata (stops well before amber wedge)
  const botGrad = mctx.createLinearGradient(0, H * 0.81, 0, H);
  botGrad.addColorStop(0.0, 'rgba(6, 18, 38, 0.0)');
  botGrad.addColorStop(1.0, 'rgba(6, 18, 38, 0.26)');
  mctx.fillStyle = botGrad;
  mctx.fillRect(0, H * 0.81, W * 0.60, H * 0.19);

  // Satin metallic roughness over amber foil wedge
  rctx.save();
  rctx.fillStyle = '#c8c8c8';
  rctx.beginPath();
  rctx.moveTo(W * 0.64, H);
  rctx.lineTo(W * 0.80, H * 0.67);
  rctx.lineTo(W, H * 0.56);
  rctx.lineTo(W, H);
  rctx.closePath();
  rctx.fill();
  rctx.restore();

  // Top-left white JakLingko-inspired swirl emblem + brand header (above chip!)
  drawTransitSwirl(mctx, 186, 178, 58, '#fcfbf9', '#0b53a6', { shadow: true });
  mctx.fillStyle = '#ffffff';
  mctx.textAlign = 'left';
  mctx.textBaseline = 'middle';
  mctx.font = '800 68px system-ui, "Segoe UI", Arial, sans-serif';
  mctx.fillText('DipJKT', 268, 158);
  mctx.fillStyle = 'rgba(226, 238, 255, 0.86)';
  mctx.font = '700 24px system-ui, "Segoe UI", Arial, sans-serif';
  mctx.fillText('ONE CARD · JAKARTA TRANSIT', 270, 206);

  // Subtle NFC halo aligned directly under Sculta's real 3D NFC relief (x=[0.2958..0.3512], z=[-0.206..-0.130])
  const nfcOriginX = wxToPx(0.301);
  const nfcCenterY = wzToPy(-0.168);
  const nfcHalo = mctx.createRadialGradient(nfcOriginX + 42, nfcCenterY, 8, nfcOriginX + 42, nfcCenterY, 84);
  nfcHalo.addColorStop(0.0, 'rgba(224, 242, 254, 0.28)');
  nfcHalo.addColorStop(1.0, 'rgba(224, 242, 254, 0.0)');
  mctx.fillStyle = nfcHalo;
  mctx.fillRect(nfcOriginX - 50, nfcCenterY - 90, 190, 180);
  drawNfcGlyph(mctx, nfcOriginX, nfcCenterY, 22, 16, 4.5, 'rgba(255,255,255,0.42)', 4);
  rctx.save();
  drawNfcGlyph(rctx, nfcOriginX, nfcCenterY, 22, 16, 5.5, '#222222', 4);
  rctx.restore();

  // Subtle embossed metallic-silver cardholder digits strictly inside cobalt blue field (clear of amber wedge!)
  const dX0 = wxToPx(-0.316);
  const dXMaxBlue = Math.min(wxToPx(0.18), W * 0.60);
  const dY0 = wzToPy(0.1385);
  const dY1 = wzToPy(0.1575);
  const digitsY = (dY0 + dY1) * 0.5 - 24;
  if (showPaintedDigits) {
    const digits = '6288  4019  2027  8841';
    const digitsMaxW = Math.max(420, dXMaxBlue - dX0);
    mctx.save();
    mctx.font = '700 46px ui-monospace, "Cascadia Mono", Consolas, monospace';
    mctx.textAlign = 'left';
    mctx.textBaseline = 'middle';
    // Deep subtle contact shadow bottom-right
    mctx.fillStyle = 'rgba(4, 14, 34, 0.62)';
    mctx.fillText(digits, dX0 + 2, digitsY + 3.5, digitsMaxW);
    // Bright beveled top-left chrome highlight
    mctx.fillStyle = 'rgba(255, 255, 255, 0.72)';
    mctx.fillText(digits, dX0 - 1, digitsY - 1.5, digitsMaxW);
    // Brushed satin silver embossed core
    const silverGrad = mctx.createLinearGradient(0, digitsY - 18, 0, digitsY + 18);
    silverGrad.addColorStop(0.0, '#f4f7fb');
    silverGrad.addColorStop(0.52, '#d5dde8');
    silverGrad.addColorStop(1.0, '#aeb9c8');
    mctx.fillStyle = silverGrad;
    mctx.fillText(digits, dX0, digitsY, digitsMaxW);
    mctx.restore();

    bctx.save();
    bctx.font = '700 46px ui-monospace, "Cascadia Mono", Consolas, monospace';
    bctx.textAlign = 'left';
    bctx.textBaseline = 'middle';
    bctx.strokeStyle = '#363636';
    bctx.lineWidth = 4.5;
    bctx.strokeText(digits, dX0 + 1.5, digitsY + 2.5, digitsMaxW);
    bctx.fillStyle = '#ececec';
    bctx.fillText(digits, dX0, digitsY, digitsMaxW);
    bctx.restore();

    rctx.save();
    rctx.font = '700 46px ui-monospace, "Cascadia Mono", Consolas, monospace';
    rctx.textAlign = 'left';
    rctx.textBaseline = 'middle';
    rctx.fillStyle = '#7c7c7c';
    rctx.fillText(digits, dX0, digitsY, digitsMaxW);
    rctx.restore();

    // Subtle expiry & cardholder label strictly inside blue zone
    mctx.save();
    mctx.textAlign = 'left';
    mctx.textBaseline = 'middle';
    mctx.font = '700 20px ui-monospace, Consolas, monospace';
    mctx.fillStyle = 'rgba(220, 234, 255, 0.72)';
    mctx.fillText('VALID THRU  08/31', dX0 + 2, digitsY + 60);
    mctx.font = '700 23px system-ui, "Segoe UI", Arial, sans-serif';
    mctx.fillStyle = 'rgba(241, 246, 255, 0.88)';
    mctx.fillText('JAKARTA COMMUTER', dX0 + 2, digitsY + 104);
    mctx.restore();

    bctx.save();
    bctx.textAlign = 'left';
    bctx.textBaseline = 'middle';
    bctx.font = '700 20px ui-monospace, Consolas, monospace';
    bctx.fillStyle = '#c8c8c8';
    bctx.fillText('VALID THRU  08/31', dX0 + 2, digitsY + 60);
    bctx.font = '700 23px system-ui, "Segoe UI", Arial, sans-serif';
    bctx.fillText('JAKARTA COMMUTER', dX0 + 2, digitsY + 104);
    bctx.restore();
  }

  // Crisp TRANSIT PASS + mode roster in wide-open center-right panel beside EMV chip!
  const tpX = Math.round(cX1 + 64);
  const tpY = Math.round((cY0 + cY1) * 0.5);
  mctx.fillStyle = '#ffffff';
  mctx.font = '800 54px system-ui, "Segoe UI", Arial, sans-serif';
  mctx.textAlign = 'left';
  mctx.textBaseline = 'middle';
  mctx.fillText('TRANSIT PASS', tpX, tpY - 24);

  mctx.fillStyle = 'rgba(232, 242, 255, 0.92)';
  mctx.font = '700 28px ui-monospace, Menlo, Consolas, monospace';
  mctx.fillText('MRT · LRT · KRL · TJ · JAK', tpX + 2, tpY + 34);

  // Subtle dark stamped word on amber wedge (bottom-right, clear of left emboss strips)
  mctx.fillStyle = '#182230';
  mctx.textAlign = 'right';
  mctx.font = '900 36px ui-monospace, Menlo, Consolas, monospace';
  mctx.fillText('e-MONEY', W - 92, H - 96);
  mctx.fillStyle = 'rgba(24, 34, 48, 0.74)';
  mctx.font = '700 18px system-ui, "Segoe UI", Arial, sans-serif';
  mctx.fillText('CONTACTLESS', W - 92, H - 58);

  // Subtle PVC fine micro-satin grain on roughness + bump
  const rng = createSeededRng(202701);
  rctx.fillStyle = 'rgba(255,255,255,0.025)';
  bctx.fillStyle = 'rgba(255,255,255,0.04)';
  for (let i = 0; i < 4200; i++) {
    const gx = rng() * W;
    const gy = rng() * H;
    const sz = 1 + rng() * 2.2;
    rctx.fillRect(gx, gy, sz, sz);
    if (i % 2 === 0) bctx.fillRect(gx, gy, 1.5, 1.5);
  }

  // Subtle beveled rim highlight/shadow around rounded perimeter
  const pad = 6;
  mctx.save();
  mctx.strokeStyle = 'rgba(255,255,255,0.22)';
  mctx.lineWidth = 4;
  mctx.beginPath();
  mctx.roundRect(pad, pad, W - pad * 2, H - pad * 2, cRadPx - 2);
  mctx.stroke();
  mctx.restore();

  bctx.save();
  bctx.strokeStyle = '#606060';
  bctx.lineWidth = 10;
  bctx.beginPath();
  bctx.roundRect(pad, pad, W - pad * 2, H - pad * 2, cRadPx - 2);
  bctx.stroke();
  bctx.restore();

  // Subtle recessed pocket lip framing the real 3D gold chip cutout
  mctx.save();
  mctx.strokeStyle = 'rgba(6, 18, 38, 0.72)';
  mctx.lineWidth = 8;
  mctx.beginPath();
  mctx.roundRect(cX0 - 4, cY0 - 4, chipW + 8, chipH + 8, chipR + 3);
  mctx.stroke();
  mctx.restore();

  bctx.save();
  bctx.strokeStyle = '#242424';
  bctx.lineWidth = 12;
  bctx.beginPath();
  bctx.roundRect(cX0 - 4, cY0 - 4, chipW + 8, chipH + 8, chipR + 3);
  bctx.stroke();
  bctx.fillStyle = '#181818';
  bctx.beginPath();
  bctx.roundRect(cX0, cY0, chipW, chipH, chipR);
  bctx.fill();
  bctx.restore();

  // Rounded-corner alpha clip so card overlay never peeks past Sculta's bevel
  mctx.globalCompositeOperation = 'destination-in';
  mctx.fillStyle = '#ffffff';
  mctx.beginPath();
  mctx.roundRect(0, 0, W, H, cRadPx);
  mctx.fill();

  // Exact transparent destination-out cutout around Sculta's real 3D EMV chip
  mctx.globalCompositeOperation = 'destination-out';
  mctx.fillStyle = '#000000';
  mctx.beginPath();
  mctx.roundRect(cX0, cY0, chipW, chipH, chipR);
  mctx.fill();
  mctx.globalCompositeOperation = 'source-over';

  mctx.restore();
  bctx.restore();
  rctx.restore();

  return {
    map: finalizeTexture(mapC.canvas, { srgb: true }),
    bumpMap: finalizeTexture(bumpC.canvas, { srgb: false }),
    roughnessMap: finalizeTexture(roughC.canvas, { srgb: false }),
    alphaTest: 0,
  };
}

// ---------------------------------------------------------------------------
// 2. NFC Card Reader Glass Pad PBR (1024x1024)
// ---------------------------------------------------------------------------

/**
 * 1024x1024 dark tempered NFC glass pad with anti-glare stipple roughness,
 * glowing emerald contactless wave emblem, concentric guide markings, and
 * subtle beveled hairline frame shadow.
 */
export function createReaderPadPBR({ width = 1024, height = 1024 } = {}) {
  const W = width;
  const H = height;
  const cx = W * 0.5;
  const cy = H * 0.5;

  const mapC = makeCanvas(W, H);
  const bumpC = makeCanvas(W, H);
  const roughC = makeCanvas(W, H);
  const emisC = makeCanvas(W, H);

  const mctx = mapC.ctx;
  const bctx = bumpC.ctx;
  const rctx = roughC.ctx;
  const ectx = emisC.ctx;

  // Base dark smoked obsidian tempered glass
  const glassGrad = mctx.createRadialGradient(cx, cy * 0.88, W * 0.04, cx, cy, W * 0.72);
  glassGrad.addColorStop(0.0, '#141c26');
  glassGrad.addColorStop(0.58, '#0c1118');
  glassGrad.addColorStop(1.0, '#070a0f');
  mctx.fillStyle = glassGrad;
  mctx.fillRect(0, 0, W, H);

  // Neutral bump + smooth tempered glass border roughness (0.47 * 0.16 = ~0.075)
  bctx.fillStyle = '#808080';
  bctx.fillRect(0, 0, W, H);
  rctx.fillStyle = '#787878';
  rctx.fillRect(0, 0, W, H);
  ectx.fillStyle = '#000000';
  ectx.fillRect(0, 0, W, H);

  // Recessed inner frosted/anti-glare active tap zone (matches reader_tap_glass r=0.096 / 0.672)
  const padInset = Math.round(W * 0.068);
  const zoneR = Math.round(W * (0.096 / 0.672) * 0.92);
  rctx.fillStyle = '#c8c8c8';
  rctx.beginPath();
  rctx.roundRect(padInset, padInset, W - padInset * 2, H - padInset * 2, zoneR);
  rctx.fill();

  // Subtle anti-glare micro-stipple inside active glass zone
  const rng = createSeededRng(88421);
  rctx.save();
  rctx.beginPath();
  rctx.roundRect(padInset + 8, padInset + 8, W - (padInset + 8) * 2, H - (padInset + 8) * 2, zoneR - 6);
  rctx.clip();
  for (let i = 0; i < 16000; i++) {
    const sx = rng() * W;
    const sy = rng() * H;
    const tone = Math.round(182 + rng() * 64);
    rctx.fillStyle = `rgb(${tone},${tone},${tone})`;
    rctx.fillRect(sx, sy, 2, 2);
  }
  rctx.restore();

  bctx.save();
  bctx.beginPath();
  bctx.roundRect(padInset + 8, padInset + 8, W - (padInset + 8) * 2, H - (padInset + 8) * 2, zoneR - 6);
  bctx.clip();
  for (let i = 0; i < 10000; i++) {
    const sx = rng() * W;
    const sy = rng() * H;
    const tone = Math.round(118 + rng() * 20);
    bctx.fillStyle = `rgb(${tone},${tone},${tone})`;
    bctx.fillRect(sx, sy, 2, 2);
  }
  bctx.restore();

  // Beveled hairline perimeter frame shadow & subtle inner sheen
  mctx.save();
  mctx.strokeStyle = 'rgba(0, 0, 0, 0.72)';
  mctx.lineWidth = 24;
  mctx.beginPath();
  mctx.roundRect(14, 14, W - 28, H - 28, zoneR + 24);
  mctx.stroke();

  mctx.strokeStyle = 'rgba(148, 163, 184, 0.22)';
  mctx.lineWidth = 3;
  mctx.beginPath();
  mctx.roundRect(padInset, padInset, W - padInset * 2, H - padInset * 2, zoneR);
  mctx.stroke();
  mctx.restore();

  bctx.save();
  bctx.strokeStyle = '#383838';
  bctx.lineWidth = 10;
  bctx.beginPath();
  bctx.roundRect(padInset, padInset, W - padInset * 2, H - padInset * 2, zoneR);
  bctx.stroke();
  bctx.strokeStyle = '#b4b4b4';
  bctx.lineWidth = 3;
  bctx.beginPath();
  bctx.roundRect(padInset + 6, padInset + 6, W - (padInset + 6) * 2, H - (padInset + 6) * 2, zoneR - 4);
  bctx.stroke();
  bctx.restore();

  // Concentric guide markings + subtle corner registration ticks (fit inside rounded glass)
  for (const [rad, alpha, lw, dash] of [
    [310, 0.16, 2.5, []],
    [258, 0.28, 3.0, [14, 12]],
    [202, 0.42, 4.0, []],
  ]) {
    mctx.save();
    mctx.strokeStyle = `rgba(16, 185, 129, ${alpha})`;
    mctx.lineWidth = lw;
    mctx.setLineDash(dash);
    mctx.beginPath();
    mctx.arc(cx, cy - 18, rad, 0, Math.PI * 2);
    mctx.stroke();
    mctx.restore();

    if (rad <= 274) {
      ectx.save();
      ectx.strokeStyle = `rgba(16, 185, 129, ${alpha * 0.95})`;
      ectx.lineWidth = lw;
      ectx.setLineDash(dash);
      ectx.beginPath();
      ectx.arc(cx, cy - 18, rad, 0, Math.PI * 2);
      ectx.stroke();
      ectx.restore();
    }

    bctx.save();
    bctx.strokeStyle = '#5e5e5e';
    bctx.lineWidth = lw + 1;
    bctx.setLineDash(dash);
    bctx.beginPath();
    bctx.arc(cx, cy - 18, rad, 0, Math.PI * 2);
    bctx.stroke();
    bctx.restore();
  }

  // Faint emerald radial glow pool behind NFC emblem
  const glow = mctx.createRadialGradient(cx, cy - 18, 12, cx, cy - 18, 250);
  glow.addColorStop(0.0, 'rgba(16, 185, 129, 0.28)');
  glow.addColorStop(0.45, 'rgba(16, 185, 129, 0.08)');
  glow.addColorStop(1.0, 'rgba(16, 185, 129, 0.0)');
  mctx.fillStyle = glow;
  mctx.fillRect(0, 0, W, H);

  const eglow = ectx.createRadialGradient(cx, cy - 18, 10, cx, cy - 18, 235);
  eglow.addColorStop(0.0, 'rgba(16, 185, 129, 0.34)');
  eglow.addColorStop(0.5, 'rgba(16, 185, 129, 0.11)');
  eglow.addColorStop(1.0, 'rgba(0, 0, 0, 0.0)');
  ectx.fillStyle = eglow;
  ectx.fillRect(0, 0, W, H);

  // Subtle corner guide brackets inside glass bezel
  const drawBracket = (ctx, x, y, sx, sy, col, lw) => {
    ctx.save();
    ctx.strokeStyle = col;
    ctx.lineWidth = lw;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(x, y + sy * 40);
    ctx.lineTo(x, y);
    ctx.lineTo(x + sx * 40, y);
    ctx.stroke();
    ctx.restore();
  };
  const bOff = 152;
  for (const [bx, by, sx, sy] of [
    [bOff, bOff, 1, 1],
    [W - bOff, bOff, -1, 1],
    [bOff, H - bOff, 1, -1],
    [W - bOff, H - bOff, -1, -1],
  ]) {
    drawBracket(mctx, bx, by, sx, sy, 'rgba(52, 211, 153, 0.42)', 4);
    drawBracket(ectx, bx, by, sx, sy, 'rgba(52, 211, 153, 0.36)', 4);
  }

  // Crisp glowing emerald contactless wave emblem centered on glass pad
  const drawCenterNfc = (ctx, col, glowBlur = 0) => {
    ctx.save();
    if (glowBlur > 0) {
      ctx.shadowColor = '#10b981';
      ctx.shadowBlur = glowBlur;
    }
    ctx.translate(cx - 56, cy - 18);
    drawNfcGlyph(ctx, 0, 0, 44, 34, 14, col, 4);
    ctx.restore();
  };
  drawCenterNfc(mctx, '#34d399', 26);
  drawCenterNfc(mctx, '#a7f3d0', 0);
  drawCenterNfc(ectx, '#10b981', 30);
  drawCenterNfc(ectx, '#6ee7b7', 0);

  // Subtle etched crisp label under ring
  mctx.save();
  mctx.fillStyle = 'rgba(209, 250, 229, 0.72)';
  mctx.font = '700 32px system-ui, "Segoe UI", Arial, sans-serif';
  mctx.textAlign = 'center';
  mctx.textBaseline = 'middle';
  mctx.fillText('TAP CARD', cx, cy + 286);
  mctx.restore();

  ectx.save();
  ectx.fillStyle = 'rgba(52, 211, 153, 0.65)';
  ectx.font = '700 32px system-ui, "Segoe UI", Arial, sans-serif';
  ectx.textAlign = 'center';
  ectx.textBaseline = 'middle';
  ectx.fillText('TAP CARD', cx, cy + 286);
  ectx.restore();

  return {
    map: finalizeTexture(mapC.canvas, { srgb: true }),
    bumpMap: finalizeTexture(bumpC.canvas, { srgb: false }),
    roughnessMap: finalizeTexture(roughC.canvas, { srgb: false }),
    emissiveMap: finalizeTexture(emisC.canvas, { srgb: true }),
  };
}

// ---------------------------------------------------------------------------
// 3. Jakarta Mikrotrans (JakLingko) Livery PBR (2048x560)
// ---------------------------------------------------------------------------

/**
 * 2048x560 pixel-accurate procedural PBR replica of the real Jakarta Mikrotrans
 * Suzuki Carry livery. Parametrically synced to `mikro-model`'s exact bounds so
 * the diagonal royal-blue/white seam and circular wheel-arch cutouts align with
 * zero step on BOTH left (`mirror = true`) and right (`mirror = false`) sides.
 *
 * Text always reads left-to-right on both sides.
 */
export function createMikrotransLiveryPBR({
  mirror = false,
  panelW = 3.56,
  panelH = 0.805,
  panelYMin = 0.335,
  xMin = -1.80,
  splitTopX = 0.160,
  splitBotX = 0.460,
  wheels = [
    { x: -0.940, y: 0.290, r: 0.345 },
    { x: 1.160, y: 0.290, r: 0.345 },
  ],
  doorSeamX = 0.570,
  showFuelCap = false,
  showDoorHandle = false,
  fuelCap = { x: -0.040, y: 0.650, r: 0.064 },
  rearBumperWrap = false,
  creaseY = 1.060,
  width = 3072,
  height = 840,
} = {}) {
  const W = width;
  const H = height;

  const mapC = makeCanvas(W, H);
  const bumpC = makeCanvas(W, H);
  const roughC = makeCanvas(W, H);
  const mctx = mapC.ctx;
  const bctx = bumpC.ctx;
  const rctx = roughC.ctx;

  // Map normalized rear(0)->front(1) panel X to canvas pixel X
  const uToCx = (u) => (mirror ? (1 - u) * W : u * W);
  const wxToU = (wx) => (wx - xMin) / panelW;
  const wxToCx = (wx) => uToCx(wxToU(wx));
  const wyToCy = (wy) => ((panelYMin + panelH - wy) / panelH) * H;

  const uSplitTop = Math.max(0.08, Math.min(0.92, wxToU(splitTopX)));
  const uSplitBot = Math.max(0.08, Math.min(0.92, wxToU(splitBotX)));
  const uSplitAt = (yn) => uSplitTop + (uSplitBot - uSplitTop) * yn;

  // Sort wheels rear->front so rear wheel arch wraps Monas/skyline cleanly
  const normWheels = (wheels || []).map((w) => ({
    x: w.x ?? w.cx ?? 0,
    y: w.y ?? w.cy ?? 0.29,
    r: w.r ?? 0.355,
  })).sort((a, b) => a.x - b.x);
  const rearWheel = normWheels[0] || { x: xMin + panelW * 0.19, y: 0.29, r: 0.355 };
  const frontWheel = normWheels[normWheels.length - 1] || { x: xMin + panelW * 0.83, y: 0.29, r: 0.355 };

  // Base automotive white cab paint (#f6f6f4) + neutral bump + matched clearcoat roughness (0.96 * 0.24 = ~0.23)
  mctx.fillStyle = '#f6f6f4';
  mctx.fillRect(0, 0, W, H);
  bctx.fillStyle = '#808080';
  bctx.fillRect(0, 0, W, H);
  rctx.fillStyle = '#f5f5f5';
  rctx.fillRect(0, 0, W, H);

  // Straight diagonal royal-blue rear section matched EXACTLY to mikro_blue_paint sRGB #0757be
  // (Flat #0757be across top y=1.140 so ZERO seam step against upper body_blue pillar!)
  const blueGrad = mctx.createLinearGradient(0, 0, 0, H);
  blueGrad.addColorStop(0.0, '#0757be');
  blueGrad.addColorStop(0.68, '#0757be');
  blueGrad.addColorStop(0.92, '#0650b0');
  blueGrad.addColorStop(1.0, '#05489e');
  mctx.fillStyle = blueGrad;
  mctx.beginPath();
  mctx.moveTo(uToCx(0), 0);
  mctx.lineTo(uToCx(uSplitTop), 0);
  mctx.lineTo(uToCx(uSplitBot), H);
  mctx.lineTo(uToCx(0), H);
  mctx.closePath();
  mctx.fill();

  // Whisper-subtle clearcoat paint orange-peel variation on bump & roughness
  const rng = createSeededRng(mirror ? 7002 : 7001);
  bctx.fillStyle = 'rgba(255,255,255,0.032)';
  rctx.fillStyle = 'rgba(255,255,255,0.026)';
  for (let i = 0; i < 6500; i++) {
    const px = rng() * W;
    const py = rng() * H;
    const s = 1.5 + rng() * 2.5;
    bctx.fillRect(px, py, s, s);
    if (i % 2 === 0) rctx.fillRect(px, py, s, s);
  }

  // Slight vinyl decal edge roughness micro-step along blue/white split
  rctx.save();
  rctx.strokeStyle = '#dcdcdc';
  rctx.lineWidth = 4;
  rctx.beginPath();
  rctx.moveTo(uToCx(uSplitTop), 0);
  rctx.lineTo(uToCx(uSplitBot), H);
  rctx.stroke();
  rctx.restore();

  // Slight glossy vinyl micro-ridge on bump along livery split
  bctx.save();
  bctx.strokeStyle = '#8b8b8b';
  bctx.lineWidth = 3;
  bctx.beginPath();
  bctx.moveTo(uToCx(uSplitTop), 0);
  bctx.lineTo(uToCx(uSplitBot), H);
  bctx.stroke();
  bctx.restore();

  // Lower rear white bumper wrap corner (matching real photo silhouette)
  if (rearBumperWrap) {
    mctx.fillStyle = '#f3f5f8';
    mctx.beginPath();
    mctx.moveTo(uToCx(0), H * 0.66);
    mctx.lineTo(uToCx(0.048), H * 0.67);
    mctx.quadraticCurveTo(uToCx(0.072), H * 0.72, uToCx(0.088), H);
    mctx.lineTo(uToCx(0), H);
    mctx.closePath();
    mctx.fill();
  }

  // Crisp cyan Monas spire + Jakarta skyline vector line-art wrapping rear wheel arch
  const rwu = wxToU(rearWheel.x);
  const rwRadU = rearWheel.r / panelW;
  const fcXWorld = fuelCap?.x ?? -0.040;
  const fcYWorld = fuelCap?.y ?? 0.650;
  const fcRWorld = fuelCap?.r ?? 0.064;
  const fcLeftU = wxToU(fcXWorld - fcRWorld);
  const archLeftU = Math.max(0.11, rwu - rwRadU * 1.15);
  const archRightU = Math.min(uSplitAt(0.88) - 0.08, rwu + rwRadU * 1.10);
  const monasPeakU = Math.max(0.145, Math.min(archLeftU + 0.032, rwu - rwRadU * 0.36));
  // Keep right skyline edge cleanly LEFT of fuel cap ring (~0.09m clear space!)
  const skyRightMaxU = Math.min(uSplitAt(0.84) - 0.042, fcLeftU - 0.024);

  const traceSkyline = (ctx, lw, color) => {
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = lw;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';

    // Clip cleanly inside the royal-blue zone so cyan line-art never bleeds onto white door
    ctx.beginPath();
    ctx.moveTo(uToCx(0), 0);
    ctx.lineTo(uToCx(uSplitTop) + (mirror ? 2 : -2), 0);
    ctx.lineTo(uToCx(uSplitBot) + (mirror ? 2 : -2), H);
    ctx.lineTo(uToCx(0), H);
    ctx.closePath();
    ctx.clip();

    // Left skyline block -> Monas spire -> descender touching rear wheel arch
    const leftPts = [
      [0.015, 0.90],
      [0.015, 0.44],
      [0.064, 0.44],
      [0.064, 0.67],
      [Math.max(0.088, monasPeakU - 0.056), 0.67],
      [Math.max(0.088, monasPeakU - 0.056), 0.40],
      [monasPeakU - 0.036, 0.40],
      // Monas wide cup & rim
      [monasPeakU - 0.025, 0.25],
      [monasPeakU - 0.013, 0.22],
      // Monas tapering obelisk + flame tip
      [monasPeakU - 0.006, 0.062],
      [monasPeakU, 0.030],
      [monasPeakU + 0.006, 0.062],
      [monasPeakU + 0.013, 0.22],
      [monasPeakU + 0.025, 0.25],
      [monasPeakU + 0.032, 0.47],
      // Step down into rear wheel-arch crown
      [archLeftU + (archRightU - archLeftU) * 0.28, 0.47],
      [archLeftU + (archRightU - archLeftU) * 0.28, 0.89],
    ];
    ctx.beginPath();
    leftPts.forEach(([u, yn], idx) => {
      if (idx === 0) ctx.moveTo(uToCx(u), yn * H);
      else ctx.lineTo(uToCx(u), yn * H);
    });
    ctx.stroke();

    // Crisp horizontal observation-deck bar across Monas cup
    ctx.lineWidth = lw * 0.72;
    ctx.beginPath();
    ctx.moveTo(uToCx(monasPeakU - 0.031), 0.25 * H);
    ctx.lineTo(uToCx(monasPeakU + 0.031), 0.25 * H);
    ctx.stroke();

    // Right skyline stepped towers wrapping forward past rear wheel arch
    if (skyRightMaxU > archRightU + 0.025) {
      const mid1 = archRightU + (skyRightMaxU - archRightU) * 0.34;
      const mid2 = archRightU + (skyRightMaxU - archRightU) * 0.65;
      const rightPts = [
        [archRightU - 0.025, 0.89],
        [archRightU - 0.025, 0.60],
        [mid1, 0.60],
        [mid1, 0.42],
        [mid2, 0.42],
        [mid2, 0.56],
        [skyRightMaxU, 0.56],
        [skyRightMaxU, 0.89],
      ];
      ctx.lineWidth = lw;
      ctx.beginPath();
      rightPts.forEach(([u, yn], idx) => {
        if (idx === 0) ctx.moveTo(uToCx(u), yn * H);
        else ctx.lineTo(uToCx(u), yn * H);
      });
      ctx.stroke();
    }
    ctx.restore();
  };
  traceSkyline(mctx, 9.5, '#19c7d9');

  // Subtle horizontal pressed side-body character crease (matches Suzuki Carry beltline)
  const cY = creaseY != null ? wyToCy(creaseY) : H * 0.20;
  if (cY > 18 && cY < H - 30) {
    mctx.save();
    mctx.strokeStyle = 'rgba(255,255,255,0.22)';
    mctx.lineWidth = 3;
    mctx.beginPath(); mctx.moveTo(0, cY - 2); mctx.lineTo(W, cY - 2); mctx.stroke();
    mctx.strokeStyle = 'rgba(10,22,40,0.16)';
    mctx.lineWidth = 3;
    mctx.beginPath(); mctx.moveTo(0, cY + 2); mctx.lineTo(W, cY + 2); mctx.stroke();
    mctx.restore();

    bctx.save();
    bctx.strokeStyle = '#9c9c9c';
    bctx.lineWidth = 4;
    bctx.beginPath(); bctx.moveTo(0, cY - 2.5); bctx.lineTo(W, cY - 2.5); bctx.stroke();
    bctx.strokeStyle = '#5c5c5c';
    bctx.lineWidth = 4;
    bctx.beginPath(); bctx.moveTo(0, cY + 2.5); bctx.lineTo(W, cY + 2.5); bctx.stroke();
    bctx.restore();
  }

  // Solid cyan circle dot above bright yellow circle dot inside blue diagonal edge
  const cyanDotU = uAtSlope(uSplitAt, 0.255, -0.045);
  const yellowDotU = uAtSlope(uSplitAt, 0.545, -0.046);
  const cyanR = Math.round(H * 0.088);
  const yellowR = Math.round(H * 0.092);

  mctx.save();
  mctx.fillStyle = '#0cb9cf';
  mctx.beginPath();
  mctx.arc(uToCx(cyanDotU), H * 0.255, cyanR, 0, Math.PI * 2);
  mctx.fill();

  mctx.fillStyle = '#f6d410';
  mctx.beginPath();
  mctx.arc(uToCx(yellowDotU), H * 0.545, yellowR, 0, Math.PI * 2);
  mctx.fill();
  mctx.restore();

  // Crisp red fuel-cap accent ring ONLY (mikro-model already provides 3D outer circular groove!)
  if (showFuelCap && !mirror) {
    const fuelX = wxToCx(fcXWorld);
    const fuelY = wyToCy(fcYWorld);
    const fuelR = (fcRWorld / panelH) * H;

    mctx.save();
    mctx.strokeStyle = '#e11d2e';
    mctx.lineWidth = 5.5;
    mctx.beginPath();
    mctx.arc(fuelX, fuelY, fuelR * 0.78, 0, Math.PI * 2);
    mctx.stroke();
    mctx.restore();
  }

  // White swirl + left-to-right readable "mikrotrans" + "Connecting the Life of Jakarta"
  // Always cleanly spaced between Monas spire right side and the cyan/yellow dots!
  const mkMinU = monasPeakU + 0.055;
  const mkMaxU = Math.min(cyanDotU, yellowDotU) - 0.052;
  const mkLeftPx = Math.min(uToCx(mkMinU), uToCx(mkMaxU));
  const mkRightPx = Math.max(uToCx(mkMinU), uToCx(mkMaxU));
  const mkSpanPx = Math.max(260, mkRightPx - mkLeftPx);
  const mkCenterPx = (mkLeftPx + mkRightPx) * 0.5;
  const mkScale = Math.max(0.66, Math.min(1.06, mkSpanPx / 500));

  const swirlR = Math.round(40 * mkScale);
  const logoTotalW = swirlR * 2 + 18 * mkScale + 382 * mkScale;
  const logoStartX = mkCenterPx - logoTotalW * 0.5;
  const logoY = H * 0.275;

  drawTransitSwirl(mctx, logoStartX + swirlR, logoY, swirlR, '#ffffff', '#0652b1', { shadow: true });

  mctx.save();
  mctx.shadowColor = 'rgba(2, 24, 62, 0.34)';
  mctx.shadowBlur = 4;
  mctx.shadowOffsetY = 2;
  mctx.fillStyle = '#ffffff';
  mctx.textAlign = 'left';
  mctx.textBaseline = 'middle';
  mctx.font = `italic 900 ${Math.round(72 * mkScale)}px system-ui, "Segoe UI", Arial, sans-serif`;
  const textX = logoStartX + swirlR * 2 + 18 * mkScale;
  mctx.fillText('mikrotrans', textX, logoY - 2 * mkScale);

  // Signature crisp accent crossbar over "trans" matching real JakLingko lockup
  const wordW = mctx.measureText('mikrotrans').width;
  mctx.fillRect(textX + wordW * 0.44, logoY - 32 * mkScale, wordW * 0.55, Math.max(3.5, 5.5 * mkScale));

  mctx.fillStyle = '#ffffff';
  mctx.font = `700 ${Math.round(26 * mkScale)}px system-ui, "Segoe UI", Arial, sans-serif`;
  mctx.fillText('Connecting the Life of Jakarta', logoStartX + 4 * mkScale, logoY + 54 * mkScale);
  mctx.restore();

  // Front cab door vertical shut-line seam (between rear side panel & white door)
  const mainDoorSeam = Array.isArray(doorSeamX) ? doorSeamX[0] : doorSeamX;
  const uDoor = mainDoorSeam != null
    ? wxToU(mainDoorSeam)
    : Math.max(uSplitTop, uSplitBot) + 0.016;
  const uDoorClamped = Math.max(Math.max(uSplitTop, uSplitBot) + 0.008, Math.min(0.76, uDoor));
  const doorX = uToCx(uDoorClamped);

  mctx.save();
  mctx.strokeStyle = 'rgba(15, 23, 42, 0.34)';
  mctx.lineWidth = 4;
  mctx.beginPath();
  mctx.moveTo(doorX, 0);
  mctx.lineTo(doorX, H);
  mctx.stroke();
  mctx.restore();

  bctx.save();
  bctx.strokeStyle = '#303030';
  bctx.lineWidth = 7;
  bctx.beginPath();
  bctx.moveTo(doorX, 0);
  bctx.lineTo(doorX, H);
  bctx.stroke();
  bctx.restore();

  rctx.save();
  rctx.strokeStyle = '#b0b0b0';
  rctx.lineWidth = 6;
  rctx.beginPath();
  rctx.moveTo(doorX, 0);
  rctx.lineTo(doorX, H);
  rctx.stroke();
  rctx.restore();

  // Subtle front panel forward door seam stopping cleanly above front wheel arch
  const fwu = wxToU(frontWheel.x);
  const fwRadU = frontWheel.r / panelW;
  const frontSeamU = Math.min(0.955, Math.max(uDoorClamped + 0.14, fwu + 0.045));
  const frontSeamEndCy = Math.max(H * 0.36, wyToCy(frontWheel.y + frontWheel.r * 0.94));
  mctx.save();
  mctx.strokeStyle = 'rgba(15, 23, 42, 0.24)';
  mctx.lineWidth = 3;
  mctx.beginPath();
  mctx.moveTo(uToCx(frontSeamU), 0);
  mctx.lineTo(uToCx(frontSeamU), frontSeamEndCy);
  mctx.stroke();
  mctx.restore();

  bctx.save();
  bctx.strokeStyle = '#484848';
  bctx.lineWidth = 5;
  bctx.beginPath();
  bctx.moveTo(uToCx(frontSeamU), 0);
  bctx.lineTo(uToCx(frontSeamU), frontSeamEndCy);
  bctx.stroke();
  bctx.restore();

  // White front door: blue TJ swirl + italic "transjakarta" (ALWAYS left-to-right, clear of door handle!)
  const tjCenterU = uDoorClamped + (Math.min(0.96, frontSeamU) - uDoorClamped) * 0.58;
  const tjX = uToCx(tjCenterU);
  const tjSwirlR = Math.round(H * 0.084);

  drawTransitSwirl(mctx, tjX, H * 0.275, tjSwirlR, '#0757be', '#ffffff');
  mctx.save();
  mctx.textAlign = 'center';
  mctx.textBaseline = 'middle';
  mctx.font = `italic 800 ${Math.round(H * 0.072)}px system-ui, "Segoe UI", Arial, sans-serif`;
  const transW = mctx.measureText('trans').width;
  const jakW = mctx.measureText('jakarta').width;
  const fullTjW = transW + jakW;
  mctx.textAlign = 'left';
  mctx.fillStyle = '#0c68d1';
  mctx.fillText('trans', tjX - fullTjW * 0.5, H * 0.455);
  mctx.fillStyle = '#063d86';
  mctx.fillText('jakarta', tjX - fullTjW * 0.5 + transW, H * 0.455);
  mctx.restore();

  // Optional painted door handle pocket (default false: mikro-model provides 3D door_handles at x=0.735!)
  if (showDoorHandle) {
    const hCenterU = uDoorClamped + 0.026;
    const hW = 50;
    const hH = 19;
    const hx = uToCx(hCenterU) - hW * 0.5;
    const hy = H * 0.135;
    mctx.save();
    mctx.fillStyle = '#181e28';
    mctx.beginPath();
    mctx.roundRect(hx, hy, hW, hH, 7);
    mctx.fill();
    mctx.strokeStyle = 'rgba(255,255,255,0.22)';
    mctx.lineWidth = 2;
    mctx.stroke();
    mctx.restore();

    bctx.save();
    bctx.fillStyle = '#2c2c2c';
    bctx.beginPath();
    bctx.roundRect(hx, hy, hW, hH, 7);
    bctx.fill();
    bctx.restore();

    rctx.save();
    rctx.fillStyle = '#9a9a9a';
    rctx.beginPath();
    rctx.roundRect(hx, hy, hW, hH, 7);
    rctx.fill();
    rctx.restore();
  }

  // 3 recessed horizontal cab cooling vents (clamped safely behind front wheel arch!)
  const maxVentEndU = fwu - fwRadU - 0.018;
  const ventLeftU = Math.min(maxVentEndU - 0.044, Math.max(uDoorClamped + 0.012, uSplitBot + 0.022));
  const ventRightU = Math.max(ventLeftU + 0.024, Math.min(maxVentEndU, ventLeftU + 0.056));
  const vW = Math.max(44, Math.abs(uToCx(ventRightU) - uToCx(ventLeftU)));
  const vX = Math.min(uToCx(ventLeftU), uToCx(ventRightU));
  for (let i = 0; i < 3; i++) {
    const vy = H * (0.61 + i * 0.072);
    const vH = 14;
    // Slight upper-edge highlight & recessed dark louver interior
    mctx.save();
    mctx.fillStyle = 'rgba(15, 23, 42, 0.22)';
    mctx.beginPath();
    mctx.roundRect(vX - 2, vy - 2, vW + 4, vH + 4, 8);
    mctx.fill();
    mctx.fillStyle = '#11161f';
    mctx.beginPath();
    mctx.roundRect(vX, vy, vW, vH, 7);
    mctx.fill();
    // Subtle lower louver lip reflection
    mctx.fillStyle = 'rgba(255,255,255,0.28)';
    mctx.fillRect(vX + 6, vy + vH - 2, vW - 12, 2);
    mctx.restore();

    bctx.save();
    bctx.fillStyle = '#181818';
    bctx.beginPath();
    bctx.roundRect(vX, vy, vW, vH, 7);
    bctx.fill();
    bctx.strokeStyle = '#ababab';
    bctx.lineWidth = 2;
    bctx.stroke();
    bctx.restore();

    rctx.save();
    rctx.fillStyle = '#d4d4d4';
    rctx.beginPath();
    rctx.roundRect(vX, vy, vW, vH, 7);
    rctx.fill();
    rctx.restore();
  }

  // Subtle lower rocker stone-chip guard texture + slight road-shadow edge grounding
  const rockerGrad = mctx.createLinearGradient(0, H * 0.87, 0, H);
  rockerGrad.addColorStop(0.0, 'rgba(0,0,0,0.0)');
  rockerGrad.addColorStop(1.0, 'rgba(8,14,24,0.16)');
  mctx.fillStyle = rockerGrad;
  mctx.fillRect(0, H * 0.87, W, H * 0.13);

  rctx.fillStyle = 'rgba(130,130,130,0.26)';
  rctx.fillRect(0, H * 0.90, W, H * 0.10);

  // Exact circular destination-out wheel-arch cutouts synced to mikro-model coords
  mctx.globalCompositeOperation = 'destination-out';
  mctx.fillStyle = '#000000';
  for (const w of normWheels) {
    const cxPx = wxToCx(w.x);
    const cyPx = wyToCy(w.y);
    const rxPx = (w.r / panelW) * W;
    const ryPx = (w.r / panelH) * H;
    mctx.beginPath();
    mctx.ellipse(cxPx, cyPx, rxPx, ryPx, 0, 0, Math.PI * 2);
    mctx.fill();
  }
  mctx.globalCompositeOperation = 'source-over';

  return {
    map: finalizeTexture(mapC.canvas, { srgb: true }),
    bumpMap: finalizeTexture(bumpC.canvas, { srgb: false }),
    roughnessMap: finalizeTexture(roughC.canvas, { srgb: false }),
  };
}

function uAtSlope(uSplitAt, yn, offset) {
  return uSplitAt(yn) + offset;
}

// ---------------------------------------------------------------------------
// 4. Discrete Circular SMD LED Matrix Display (2048x352)
// ---------------------------------------------------------------------------

const LED_THEMES = {
  amber: {
    litCore: '#ffd966',
    litMid: '#ffab14',
    litHalo: 'rgba(255, 152, 16, 0.42)',
    badgeCore: '#ffe994',
    badgeMid: '#ffb81c',
    unlit: 'rgba(255, 190, 96, 0.055)',
    labelMid: '#ffbe40',
    housingTop: '#0b0c0e',
    housingBot: '#050607',
  },
  blue: {
    litCore: '#d8f3ff',
    litMid: '#38bdf8',
    litHalo: 'rgba(56, 189, 248, 0.42)',
    badgeCore: '#e0f2fe',
    badgeMid: '#0ea5e9',
    unlit: 'rgba(125, 211, 252, 0.055)',
    labelMid: '#7dd3fc',
    housingTop: '#080c12',
    housingBot: '#04060a',
  },
  white: {
    litCore: '#ffffff',
    litMid: '#e2e8f0',
    litHalo: 'rgba(226, 232, 240, 0.36)',
    badgeCore: '#ffffff',
    badgeMid: '#cbd5e1',
    unlit: 'rgba(226, 232, 240, 0.048)',
    labelMid: '#f1f5f9',
    housingTop: '#090b0f',
    housingBot: '#050609',
  },
};

/**
 * 2048x352 ultra-authentic discrete circular SMD LED dot-matrix sign.
 * Supports themes `'amber'` (TransJakarta), `'blue'`, and `'white'` (MRT).
 */
export function createLedMatrixPBR({
  lineNum = '1',
  dest = 'BUNDARAN HI',
  arrow = '→',
  label = 'TUJUAN / TO',
  theme = 'amber',
  width = 2048,
  height = 352,
} = {}) {
  const W = width;
  const H = height;
  const pal = LED_THEMES[theme] || LED_THEMES.amber;

  const mapC = makeCanvas(W, H);
  const emisC = makeCanvas(W, H);
  const maskC = makeCanvas(W, H);
  const mctx = mapC.ctx;
  const ectx = emisC.ctx;
  const kctx = maskC.ctx;

  // Dark ribbed anti-glare louver housing
  const hGrad = mctx.createLinearGradient(0, 0, 0, H);
  hGrad.addColorStop(0, pal.housingTop);
  hGrad.addColorStop(1, pal.housingBot);
  mctx.fillStyle = hGrad;
  mctx.fillRect(0, 0, W, H);
  ectx.fillStyle = '#000000';
  ectx.fillRect(0, 0, W, H);

  // Proportional vertical scale so slim MRT bezels (e.g. 2048x224) keep crisp circular LEDs
  const s = H / 352;
  const hasLabel = Boolean(label && String(label).trim().length > 0);
  const pitch = Math.max(6, Math.round(8 * s));
  const rUnlit = pitch * 0.275;
  const rLit = pitch * 0.332;
  const rHalo = pitch * 0.532;
  const marginX = Math.max(12, Math.round(20 * s));
  const marginY = Math.max(10, Math.round(16 * s));

  mctx.fillStyle = 'rgba(255,255,255,0.022)';
  for (let y = marginY - Math.round(4 * s); y < H - marginY; y += pitch) {
    mctx.fillRect(0, y, W, Math.max(1, 1.5 * s));
  }

  // Render crisp typography + inverse route badge onto offscreen mask for LED sampling
  kctx.clearRect(0, 0, W, H);
  const badgeX = Math.round(36 * s);
  const badgeY = Math.round(30 * s);
  const badgeSize = Math.round(H - 60 * s);

  kctx.fillStyle = '#ff0000'; // Red channel = route badge box region
  kctx.beginPath();
  kctx.roundRect(badgeX, badgeY, badgeSize, badgeSize, Math.round(30 * s));
  kctx.fill();

  // Knock out crisp bold route number inside badge box
  kctx.globalCompositeOperation = 'destination-out';
  kctx.fillStyle = '#000000';
  const baseBadgeFont = String(lineNum).length >= 3 ? 132 : String(lineNum).length === 2 ? 174 : 214;
  kctx.font = `900 ${Math.round(baseBadgeFont * s)}px system-ui, "Segoe UI", Arial, sans-serif`;
  kctx.textAlign = 'center';
  kctx.textBaseline = 'middle';
  kctx.fillText(String(lineNum), badgeX + badgeSize * 0.5, badgeY + badgeSize * 0.53);
  kctx.globalCompositeOperation = 'source-over';

  // Green channel = optional TUJUAN / TO header row
  const textX = badgeX + badgeSize + Math.round(44 * s);
  const maxTextW = W - textX - Math.round(42 * s);
  kctx.textAlign = 'left';
  kctx.textBaseline = 'middle';
  if (hasLabel) {
    kctx.fillStyle = '#00ff00';
    kctx.font = `800 ${Math.round(72 * s)}px ui-monospace, "Cascadia Mono", Consolas, monospace`;
    kctx.fillText(String(label), textX, Math.round(82 * s), maxTextW);
  }

  // Blue channel = bold destination + crisp geometric arrow
  kctx.fillStyle = '#0000ff';
  const trimmedArrow = arrow ? String(arrow).trim() : '';
  const hasRightArrow = trimmedArrow === '→' || trimmedArrow === '->';
  const arrowReserve = hasRightArrow ? Math.round(148 * s) : 0;
  const destY = hasLabel ? Math.round(232 * s) : Math.round(H * 0.52);
  const destFont = hasLabel ? Math.round(156 * s) : Math.round(220 * s);
  kctx.font = `900 ${destFont}px system-ui, "Segoe UI", Arial, sans-serif`;
  if (hasRightArrow) {
    kctx.fillText(String(dest), textX, destY, maxTextW - arrowReserve);
    const measuredW = Math.min(maxTextW - arrowReserve, kctx.measureText(String(dest)).width);
    const ax0 = textX + measuredW + Math.round(28 * s);
    const ax1 = Math.min(W - Math.round(44 * s), ax0 + Math.round(108 * s));
    const ay = destY - Math.round(4 * s);
    if (ax1 - ax0 >= Math.round(52 * s)) {
      kctx.fillRect(ax0, ay - Math.round(14 * s), ax1 - ax0 - Math.round(38 * s), Math.round(28 * s));
      kctx.beginPath();
      kctx.moveTo(ax1 - Math.round(52 * s), ay - Math.round(52 * s));
      kctx.lineTo(ax1, ay);
      kctx.lineTo(ax1 - Math.round(52 * s), ay + Math.round(52 * s));
      kctx.lineTo(ax1 - Math.round(66 * s), ay + Math.round(36 * s));
      kctx.lineTo(ax1 - Math.round(30 * s), ay);
      kctx.lineTo(ax1 - Math.round(66 * s), ay - Math.round(36 * s));
      kctx.closePath();
      kctx.fill();
    }
  } else {
    const destStr = trimmedArrow ? `${dest} ${trimmedArrow}` : String(dest);
    kctx.fillText(destStr, textX, destY, maxTextW);
  }

  const img = kctx.getImageData(0, 0, W, H).data;

  // Pass 1: unlit SMD diodes across entire housing matrix
  mctx.fillStyle = pal.unlit;
  for (let gy = marginY; gy <= H - marginY; gy += pitch) {
    for (let gx = marginX; gx <= W - marginX; gx += pitch) {
      mctx.beginPath();
      mctx.arc(gx, gy, rUnlit, 0, Math.PI * 2);
      mctx.fill();
    }
  }

  // Gather lit LED coordinates once for crisp multi-pass rendering
  const litDots = [];
  for (let gy = marginY; gy <= H - marginY; gy += pitch) {
    for (let gx = marginX; gx <= W - marginX; gx += pitch) {
      const idx = (gy * W + gx) * 4;
      const rr = img[idx];
      const gg = img[idx + 1];
      const bb = img[idx + 2];
      const aa = img[idx + 3];
      if (aa > 100 && (rr > 80 || gg > 80 || bb > 80)) {
        const kind = rr >= gg && rr >= bb ? 'badge' : gg >= bb ? 'label' : 'dest';
        const jitter = 0.84 + seededNoise(gx * 0.13, gy * 0.13, 4099) * 0.24;
        litDots.push({ gx, gy, kind, jitter });
      }
    }
  }

  // Pass 2: soft ambient crosstalk bloom halo behind lit diodes
  for (const ctx of [mctx, ectx]) {
    ctx.fillStyle = pal.litHalo;
    for (let i = 0; i < litDots.length; i++) {
      const d = litDots[i];
      ctx.beginPath();
      ctx.arc(d.gx, d.gy, rHalo * (0.92 + (d.jitter - 0.84) * 0.45), 0, Math.PI * 2);
      ctx.fill();
    }
  }

  // Pass 3: discrete SMD diode bulb body
  for (const ctx of [mctx, ectx]) {
    for (let i = 0; i < litDots.length; i++) {
      const d = litDots[i];
      ctx.globalAlpha = Math.min(1, d.jitter);
      ctx.fillStyle = d.kind === 'badge'
        ? pal.badgeMid
        : d.kind === 'label'
          ? pal.labelMid
          : pal.litMid;
      ctx.beginPath();
      ctx.arc(d.gx, d.gy, rLit, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;
  }

  // Pass 4: crisp bright inner phosphor dot inside every lit LED
  for (const ctx of [mctx, ectx]) {
    for (let i = 0; i < litDots.length; i++) {
      const d = litDots[i];
      ctx.globalAlpha = Math.min(1, 0.72 + (d.jitter - 0.84) * 1.1);
      ctx.fillStyle = d.kind === 'badge' ? pal.badgeCore : pal.litCore;
      ctx.beginPath();
      ctx.arc(d.gx, d.gy, rLit * 0.50, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;
  }

  // Subtle recessed inner smoked glass vignette along matrix bezel edges
  const frameShadow = mctx.createLinearGradient(0, 0, 0, H);
  frameShadow.addColorStop(0.0, 'rgba(0,0,0,0.45)');
  frameShadow.addColorStop(0.08, 'rgba(0,0,0,0)');
  frameShadow.addColorStop(0.92, 'rgba(0,0,0,0)');
  frameShadow.addColorStop(1.0, 'rgba(0,0,0,0.52)');
  mctx.fillStyle = frameShadow;
  mctx.fillRect(0, 0, W, H);

  return {
    map: finalizeTexture(mapC.canvas, { srgb: true }),
    emissiveMap: finalizeTexture(emisC.canvas, { srgb: true }),
  };
}

// ---------------------------------------------------------------------------
// 5. Seamless Brushed Metal PBR (512x512)
// ---------------------------------------------------------------------------

/**
 * Seamless 512x512 anisotropic brushed stainless steel / anodized aluminum PBR set.
 * Supports `direction: 'horizontal' | 'vertical'` and `scale` repeat multiplier.
 */
export function createBrushedMetalPBR({
  baseHex = '#c9cfd6',
  direction = 'horizontal',
  scale = 1,
  size = 512,
} = {}) {
  const S = size;
  const [br, bg, bb] = parseHexRgb(baseHex);
  const vert = direction === 'vertical';

  const mapC = makeCanvas(S, S);
  const bumpC = makeCanvas(S, S);
  const roughC = makeCanvas(S, S);

  const mImg = mapC.ctx.createImageData(S, S);
  const bImg = bumpC.ctx.createImageData(S, S);
  const rImg = roughC.ctx.createImageData(S, S);

  // Precompute seamless 1D streak profile perpendicular to brush grain
  const streaks = new Float32Array(S);
  const bands = new Float32Array(S);
  for (let i = 0; i < S; i++) {
    const fine = seededNoise(i, 19, 3311) * 0.65 + seededNoise(i * 2, 7, 3391) * 0.35;
    const med = tileableNoise((i / S) * 16, 0, 16, 1, 5101);
    streaks[i] = fine - 0.5;
    bands[i] = med - 0.5;
  }

  for (let y = 0; y < S; y++) {
    for (let x = 0; x < S; x++) {
      const a = vert ? x : y;
      const b = vert ? y : x;

      // Very gentle periodic longitudinal break so streaks feel natural, not sterile
      const u = b / S;
      const v = a / S;
      const streakLong = tileableNoise(u * 4, v * 48, 4, 48, 4217) - 0.5;
      const micro = seededNoise(x, y, 9127) - 0.5;

      const grain = streaks[a] * 0.62 + bands[a] * 0.24 + streakLong * 0.24 + micro * 0.08;
      const toneDelta = grain * 30;
      const idx = (y * S + x) * 4;

      mImg.data[idx] = clampByte(br + toneDelta);
      mImg.data[idx + 1] = clampByte(bg + toneDelta);
      mImg.data[idx + 2] = clampByte(bb + toneDelta);
      mImg.data[idx + 3] = 255;

      const bVal = clampByte(128 + grain * 145);
      bImg.data[idx] = bVal;
      bImg.data[idx + 1] = bVal;
      bImg.data[idx + 2] = bVal;
      bImg.data[idx + 3] = 255;

      // Linear roughness map centered ~0.28 (anisotropic micro-range ~0.18..0.40)
      const rVal = clampByte(72 + Math.abs(streaks[a]) * 56 - bands[a] * 22 + streakLong * 18);
      rImg.data[idx] = rVal;
      rImg.data[idx + 1] = rVal;
      rImg.data[idx + 2] = rVal;
      rImg.data[idx + 3] = 255;
    }
  }

  mapC.ctx.putImageData(mImg, 0, 0);
  bumpC.ctx.putImageData(bImg, 0, 0);
  roughC.ctx.putImageData(rImg, 0, 0);

  return {
    map: finalizeTexture(mapC.canvas, { srgb: true, repeat: true, repeatX: scale, repeatY: scale }),
    bumpMap: finalizeTexture(bumpC.canvas, { srgb: false, repeat: true, repeatX: scale, repeatY: scale }),
    roughnessMap: finalizeTexture(roughC.canvas, { srgb: false, repeat: true, repeatX: scale, repeatY: scale }),
  };
}

// ---------------------------------------------------------------------------
// 6. Seamless Commercial Tire Tread PBR (512x512)
// ---------------------------------------------------------------------------

/**
 * Seamless 512x512 circumferential rib grooves + diagonal tread sipes +
 * matte vulcanized rubber variation.
 */
export function createTireTreadPBR({ size = 512, repeatX = 1, repeatY = 2 } = {}) {
  const S = size;
  const bumpC = makeCanvas(S, S);
  const roughC = makeCanvas(S, S);
  const bctx = bumpC.ctx;
  const rctx = roughC.ctx;

  // Raised matte rubber blocks base
  bctx.fillStyle = '#cfcfcf';
  bctx.fillRect(0, 0, S, S);
  rctx.fillStyle = '#b4b4b4';
  rctx.fillRect(0, 0, S, S);

  // 4 deep circumferential rain rib grooves
  const grooves = [0.20, 0.39, 0.61, 0.80];
  for (const gxNorm of grooves) {
    const gx = gxNorm * S;
    const gW = S * 0.044;
    bctx.fillStyle = '#202020';
    bctx.fillRect(gx - gW * 0.5, 0, gW, S);
    // Chamfered groove shoulder bevels
    bctx.fillStyle = '#6c6c6c';
    bctx.fillRect(gx - gW * 0.5 - 4, 0, 4, S);
    bctx.fillRect(gx + gW * 0.5, 0, 4, S);

    // Rougher recessed groove floor
    rctx.fillStyle = '#ececec';
    rctx.fillRect(gx - gW * 0.5, 0, gW, S);
  }

  // Periodic diagonal shoulder & center rib sipes (seamless across Y modulo S!)
  const rows = 12;
  const rowStep = S / rows;
  const drawDiagonalSipe = (ctx, x0, y0, x1, y1, lw, col) => {
    ctx.strokeStyle = col;
    ctx.lineWidth = lw;
    ctx.lineCap = 'butt';
    for (const dy of [-S, 0, S]) {
      ctx.beginPath();
      ctx.moveTo(x0, y0 + dy);
      ctx.lineTo(x1, y1 + dy);
      ctx.stroke();
    }
  };

  for (let i = 0; i < rows; i++) {
    const y = i * rowStep;
    const half = rowStep * 0.5;
    // Left shoulder lug slots
    drawDiagonalSipe(bctx, 0.00 * S, y + 6, 0.178 * S, y + 22, 8, '#303030');
    drawDiagonalSipe(rctx, 0.00 * S, y + 6, 0.178 * S, y + 22, 9, '#e0e0e0');
    // Right shoulder lug slots (staggered half-pitch for realistic commercial tread)
    drawDiagonalSipe(bctx, 0.822 * S, y + half + 22, 1.00 * S, y + half + 6, 8, '#303030');
    drawDiagonalSipe(rctx, 0.822 * S, y + half + 22, 1.00 * S, y + half + 6, 9, '#e0e0e0');

    // Inner intermediate rib sipes
    drawDiagonalSipe(bctx, 0.222 * S, y + 18, 0.368 * S, y + 4, 4.5, '#585858');
    drawDiagonalSipe(bctx, 0.632 * S, y + half + 4, 0.778 * S, y + half + 18, 4.5, '#585858');

    // Center rib micro-sipes
    drawDiagonalSipe(bctx, 0.415 * S, y + 6, 0.49 * S, y + 16, 3.5, '#686868');
    drawDiagonalSipe(bctx, 0.51 * S, y + half + 16, 0.585 * S, y + half + 6, 3.5, '#686868');
  }

  // Fine matte vulcanized rubber grain layered seamlessly over bump & roughness
  const bImg = bctx.getImageData(0, 0, S, S);
  const rImg = rctx.getImageData(0, 0, S, S);
  for (let y = 0; y < S; y++) {
    const v = y / S;
    for (let x = 0; x < S; x++) {
      const u = x / S;
      const n = tileableFbm(u, v, 16, 3, 6619) - 0.5;
      const fine = seededNoise(x, y, 6691) - 0.5;
      const idx = (y * S + x) * 4;
      const bVal = clampByte(bImg.data[idx] + n * 24 + fine * 12);
      bImg.data[idx] = bVal;
      bImg.data[idx + 1] = bVal;
      bImg.data[idx + 2] = bVal;

      const rVal = clampByte(rImg.data[idx] + n * 34 + fine * 14);
      rImg.data[idx] = rVal;
      rImg.data[idx + 1] = rVal;
      rImg.data[idx + 2] = rVal;
    }
  }
  bctx.putImageData(bImg, 0, 0);
  rctx.putImageData(rImg, 0, 0);

  return {
    bumpMap: finalizeTexture(bumpC.canvas, { srgb: false, repeat: true, repeatX, repeatY }),
    roughnessMap: finalizeTexture(roughC.canvas, { srgb: false, repeat: true, repeatX, repeatY }),
  };
}

// ---------------------------------------------------------------------------
// 7. Seamless Precast Architectural Concrete PBR (512x512)
// ---------------------------------------------------------------------------

/**
 * Seamless 512x512 warm cream-grey architectural precast concrete harmonizing
 * with the #f2f0eb gallery studio background. Includes micro-pores, gentle
 * aggregate speckling, formwork panel seam lines, and tie-rod dimples.
 */
export function createConcretePBR({ size = 512, repeatX = 1, repeatY = 1 } = {}) {
  const S = size;
  const mapC = makeCanvas(S, S);
  const bumpC = makeCanvas(S, S);
  const roughC = makeCanvas(S, S);

  const mImg = mapC.ctx.createImageData(S, S);
  const bImg = bumpC.ctx.createImageData(S, S);
  const rImg = roughC.ctx.createImageData(S, S);

  // Warm precast architectural cream-grey base (#dedbd3)
  const baseR = 222;
  const baseG = 219;
  const baseB = 211;

  for (let y = 0; y < S; y++) {
    const v = y / S;
    for (let x = 0; x < S; x++) {
      const u = x / S;
      const macro = tileableFbm(u, v, 4, 4, 1777) - 0.5;
      const micro = tileableFbm(u, v, 24, 2, 1847) - 0.5;
      const speck = seededNoise(x, y, 1931) - 0.5;

      // Subtle mineral air-void micro-pores
      const poreN = seededNoise(Math.floor(x / 2), Math.floor(y / 2), 1999);
      const isPore = poreN > 0.992 ? -1 : 0;

      const delta = macro * 22 + micro * 10 + speck * 6 + isPore * 18;
      const idx = (y * S + x) * 4;

      mImg.data[idx] = clampByte(baseR + delta);
      mImg.data[idx + 1] = clampByte(baseG + delta - 0.5);
      mImg.data[idx + 2] = clampByte(baseB + delta - 1.5);
      mImg.data[idx + 3] = 255;

      const bVal = clampByte(132 + macro * 34 + micro * 38 + speck * 16 + isPore * 68);
      bImg.data[idx] = bVal;
      bImg.data[idx + 1] = bVal;
      bImg.data[idx + 2] = bVal;
      bImg.data[idx + 3] = 255;

      // Matte architectural concrete (~0.80..0.95)
      const rVal = clampByte(218 - macro * 24 + micro * 18 - isPore * 22);
      rImg.data[idx] = rVal;
      rImg.data[idx + 1] = rVal;
      rImg.data[idx + 2] = rVal;
      rImg.data[idx + 3] = 255;
    }
  }

  mapC.ctx.putImageData(mImg, 0, 0);
  bumpC.ctx.putImageData(bImg, 0, 0);
  roughC.ctx.putImageData(rImg, 0, 0);

  // Subtle precast formwork panel seam lines (2x2 clean grid, wraps seamlessly!)
  const drawSeams = (ctx, col, lw) => {
    ctx.strokeStyle = col;
    ctx.lineWidth = lw;
    for (const p of [0, S * 0.5]) {
      ctx.beginPath(); ctx.moveTo(p, 0); ctx.lineTo(p, S); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(0, p); ctx.lineTo(S, p); ctx.stroke();
    }
  };
  drawSeams(mapC.ctx, 'rgba(130, 126, 118, 0.22)', 2);
  drawSeams(bumpC.ctx, '#585858', 3);
  drawSeams(roughC.ctx, '#e6e6e6', 3);

  // Subtle precast formwork tie-rod dimples inside each panel
  for (const px of [0.10, 0.40, 0.60, 0.90]) {
    for (const py of [0.14, 0.36, 0.64, 0.86]) {
      mapC.ctx.fillStyle = 'rgba(132, 128, 120, 0.30)';
      mapC.ctx.beginPath();
      mapC.ctx.arc(px * S, py * S, 3.0, 0, Math.PI * 2);
      mapC.ctx.fill();

      bumpC.ctx.fillStyle = '#505050';
      bumpC.ctx.beginPath();
      bumpC.ctx.arc(px * S, py * S, 3.5, 0, Math.PI * 2);
      bumpC.ctx.fill();
    }
  }

  return {
    map: finalizeTexture(mapC.canvas, { srgb: true, repeat: true, repeatX, repeatY }),
    bumpMap: finalizeTexture(bumpC.canvas, { srgb: false, repeat: true, repeatX, repeatY }),
    roughnessMap: finalizeTexture(roughC.canvas, { srgb: false, repeat: true, repeatX, repeatY }),
  };
}

// ---------------------------------------------------------------------------
// 8. Authentic Indonesian Public-Transit License Plate (512x168)
// ---------------------------------------------------------------------------

/**
 * Crisp Indonesian transit license plate (default yellow commercial plate with
 * embossed black lettering, thin border, mounting bolts, and expiry subText).
 */
export function createPlateTexture(plateText = 'B 7419 TJ', subText = '08 · 29', {
  bg = '#efc018',
  fg = '#13161b',
  width = 1024,
  height = 336,
} = {}) {
  const LW = 512;
  const LH = 168;
  const { canvas, ctx } = makeCanvas(width, height);
  ctx.save();
  ctx.scale(width / LW, height / LH);
  const W = LW;
  const H = LH;

  // Base painted plate metal gradient
  const grad = ctx.createLinearGradient(0, 0, 0, H);
  grad.addColorStop(0.0, bg);
  grad.addColorStop(0.45, bg);
  grad.addColorStop(1.0, '#d8aa0e');
  if (bg !== '#efc018') {
    ctx.fillStyle = bg;
  } else {
    ctx.fillStyle = grad;
  }
  ctx.beginPath();
  ctx.roundRect(0, 0, W, H, 16);
  ctx.fill();

  // Outer pressed metal lip + inner crisp black border
  ctx.strokeStyle = fg;
  ctx.lineWidth = 7;
  ctx.beginPath();
  ctx.roundRect(9, 9, W - 18, H - 18, 12);
  ctx.stroke();

  ctx.strokeStyle = 'rgba(255,255,255,0.28)';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.roundRect(14, 14, W - 28, H - 28, 9);
  ctx.stroke();

  // Mounting bolts
  for (const bx of [36, W - 36]) {
    ctx.fillStyle = 'rgba(0,0,0,0.28)';
    ctx.beginPath(); ctx.arc(bx, H * 0.5 + 1.5, 7, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = '#525864';
    ctx.beginPath(); ctx.arc(bx, H * 0.5, 5.5, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = 'rgba(255,255,255,0.45)';
    ctx.beginPath(); ctx.arc(bx - 1.5, H * 0.5 - 1.5, 2, 0, Math.PI * 2); ctx.fill();
  }

  // Embossed plate number
  ctx.save();
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = '900 72px system-ui, "Segoe UI", Arial, sans-serif';
  ctx.fillStyle = 'rgba(255,255,255,0.32)';
  ctx.fillText(String(plateText), W * 0.5 - 1, H * 0.42 - 1.5, W - 110);
  ctx.fillStyle = fg;
  ctx.fillText(String(plateText), W * 0.5, H * 0.42, W - 110);

  // Expiry month · year centered below
  if (subText) {
    ctx.font = '800 30px ui-monospace, "Cascadia Mono", Consolas, monospace';
    ctx.fillStyle = 'rgba(255,255,255,0.25)';
    ctx.fillText(String(subText), W * 0.5 - 0.8, H * 0.78 - 1);
    ctx.fillStyle = fg;
    ctx.fillText(String(subText), W * 0.5, H * 0.78);
  }
  ctx.restore();

  ctx.restore();

  return finalizeTexture(canvas, { srgb: true });
}

// ---------------------------------------------------------------------------
// 9. Ultra-Soft Radial Gaussian Contact Shadow Texture (512x512)
// ---------------------------------------------------------------------------

/**
 * Ultra-soft smooth radial Gaussian ambient occlusion blob decaying strictly
 * to zero alpha well inside the edge for grounded vehicle contact shadows on
 * the seamless shadow-catcher floor.
 */
export function createContactShadowTexture({
  size = 512,
  color = [20, 26, 36],
  peakAlpha = 0.62,
  falloff = 5.4,
} = {}) {
  const S = size;
  const { canvas, ctx } = makeCanvas(S, S);
  const img = ctx.createImageData(S, S);
  const [cr, cg, cb] = Array.isArray(color) ? color : parseHexRgb(color, [20, 26, 36]);
  const half = (S - 1) * 0.5;

  for (let y = 0; y < S; y++) {
    const ny = (y - half) / half;
    for (let x = 0; x < S; x++) {
      const nx = (x - half) / half;
      const r2 = nx * nx + ny * ny;
      let alpha = 0;
      if (r2 < 1.0) {
        // Smooth Gaussian multiplied by smooth edge fade so border is exact 0
        const edgeFade = smoothstep01(1.0 - r2);
        alpha = peakAlpha * Math.exp(-falloff * r2) * edgeFade;
      }
      const idx = (y * S + x) * 4;
      img.data[idx] = cr;
      img.data[idx + 1] = cg;
      img.data[idx + 2] = cb;
      img.data[idx + 3] = clampByte(alpha * 255);
    }
  }
  ctx.putImageData(img, 0, 0);

  return finalizeTexture(canvas, { srgb: true, anisotropy: 4 });
}
