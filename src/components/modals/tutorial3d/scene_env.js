import * as THREE from 'three';

/**
 * Procedural HDR studio softbox environment & PBR material pipeline
 * for DipJKT 3D Scrollytelling (Apple / Porsche-configurator look).
 *
 * Uses zero external CDN requests — 100% procedural CanvasTextures + PMREM.
 */

// Soft feathered studio softbox radiance map (linear white falloff)
function createSoftboxTexture(size = 256, featherX = 0.22, featherY = 0.28) {
  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  const ctx = c.getContext('2d');
  const img = ctx.createImageData(size, size);
  const data = img.data;

  const smoothstep = (edge0, edge1, x) => {
    const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
    return t * t * (3 - 2 * t);
  };

  for (let y = 0; y < size; y++) {
    const ny = Math.abs((y / (size - 1)) * 2 - 1);
    const fy = 1 - smoothstep(1 - featherY * 2, 1, ny);
    for (let x = 0; x < size; x++) {
      const nx = Math.abs((x / (size - 1)) * 2 - 1);
      const fx = 1 - smoothstep(1 - featherX * 2, 1, nx);
      // Slight hot center falloff mimicking real Broncolor diffusion silk
      const centerBoost = 0.86 + 0.14 * (1 - Math.min(1, Math.hypot(nx, ny) * 0.85));
      const v = Math.max(0, Math.min(255, Math.round(fx * fy * centerBoost * 255)));
      const idx = (y * size + x) * 4;
      data[idx] = v;
      data[idx + 1] = v;
      data[idx + 2] = v;
      data[idx + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.NoColorSpace;
  tex.needsUpdate = true;
  return tex;
}

// Studio dome cyclorama texture: silky feathered studio wrap + smooth floor falloff (ZERO hard horizon line!)
function createStudioDomeTexture() {
  const c = document.createElement('canvas');
  c.width = 512;
  c.height = 512;
  const ctx = c.getContext('2d');
  const g = ctx.createLinearGradient(0, 0, 0, 512);
  // Top zenith (+Y)
  g.addColorStop(0.0, '#d8e0ea');
  // Upper soft daylight dome
  g.addColorStop(0.28, '#eaeceb');
  // Soft warm gallery wrap above horizon
  g.addColorStop(0.42, '#f3f1ec');
  // Smooth feathered transition through horizon (no razor slice across angled card face!)
  g.addColorStop(0.50, '#dfe2e6');
  g.addColorStop(0.58, '#a6aeb9');
  g.addColorStop(0.68, '#5a6372');
  g.addColorStop(0.80, '#2a313c');
  g.addColorStop(0.92, '#1b2029');
  // Nadir (-Y)
  g.addColorStop(1.0, '#141820');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 512, 512);

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.mapping = THREE.EquirectangularReflectionMapping;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Generates an HDR PMREM studio environment featuring:
 * - Warm overhead softbox + long X-axis specular ribbon (for MRT steel & TJ roof curves)
 * - Crisp cool side kicker strips (for windshields, clearcoat flanks & chrome trim)
 * - Subtle warm front accent card (for gold EMV chip bevel & raked noses)
 * - Negative-fill dark flags for realistic specular-to-shadow automotive bite
 * - Bright horizon strip + dark lower floor trap
 */
export function createStudioEnvironment(renderer) {
  const pmrem = new THREE.PMREMGenerator(renderer);
  pmrem.compileEquirectangularShader();

  const envScene = new THREE.Scene();
  const softboxTex = createSoftboxTexture(256, 0.24, 0.28);
  const stripTex = createSoftboxTexture(256, 0.14, 0.36);
  const domeTex = createStudioDomeTexture();

  // Enclosing cyclorama dome (emissive-only so PMREM sees exact studio luminance)
  const domeGeo = new THREE.SphereGeometry(40, 32, 24);
  const domeMat = new THREE.MeshBasicMaterial({
    map: domeTex,
    side: THREE.BackSide,
    toneMapped: false,
  });
  const dome = new THREE.Mesh(domeGeo, domeMat);
  envScene.add(dome);

  const planeGeo = new THREE.PlaneGeometry(1, 1);
  const disposableMats = [domeMat];

  const addPanel = ({ pos, rot, size, color, intensity, tex = softboxTex }) => {
    const mat = new THREE.MeshLambertMaterial({
      color: 0x000000,
      emissive: new THREE.Color(color),
      emissiveMap: tex,
      emissiveIntensity: intensity,
      side: THREE.DoubleSide,
    });
    disposableMats.push(mat);
    const mesh = new THREE.Mesh(planeGeo, mat);
    mesh.position.set(pos[0], pos[1], pos[2]);
    if (rot) mesh.rotation.set(rot[0], rot[1], rot[2]);
    mesh.scale.set(size[0], size[1], 1);
    envScene.add(mesh);
    return mesh;
  };

  const addNegFlag = ({ pos, lookAt, size, color = '#0a0d12' }) => {
    const mat = new THREE.MeshBasicMaterial({
      color: new THREE.Color(color),
      side: THREE.DoubleSide,
      toneMapped: false,
    });
    disposableMats.push(mat);
    const mesh = new THREE.Mesh(planeGeo, mat);
    mesh.position.set(pos[0], pos[1], pos[2]);
    mesh.lookAt(lookAt[0], lookAt[1], lookAt[2]);
    mesh.scale.set(size[0], size[1], 1);
    envScene.add(mesh);
    return mesh;
  };

  // 1. Primary warm overhead softbox bank
  const mainOverhead = addPanel({
    pos: [1.5, 13.5, 4.5],
    size: [18, 8.5],
    color: '#fff4e4',
    intensity: 3.4,
    tex: softboxTex,
  });
  mainOverhead.lookAt(0, 0, 0);

  // 2. Long overhead automotive reflection ribbon sweeping parallel to train/bus length (X axis)
  const ribbonOverhead = addPanel({
    pos: [0, 11.2, 6.2],
    size: [30, 3.1],
    color: '#ffffff',
    intensity: 4.1,
    tex: stripTex,
  });
  ribbonOverhead.lookAt(0, 1.2, 0);

  // 3. Rear-side long cool reflection ribbon (gives glass & stainless steel crisp opposing edge)
  const rearRibbon = addPanel({
    pos: [-2, 8.6, -12.5],
    size: [28, 3.4],
    color: '#cfe5ff',
    intensity: 3.5,
    tex: stripTex,
  });
  rearRibbon.lookAt(0, 1.5, 0);

  // 4. Crisp cool left kicker strip (+Z / -X grazing cab noses & side bevels)
  const leftKicker = addPanel({
    pos: [-14.5, 4.2, 7.5],
    size: [3.2, 12.0],
    color: '#d4e9ff',
    intensity: 3.2,
    tex: stripTex,
  });
  leftKicker.lookAt(0, 1.2, 0);

  // 5. Warm front-right key accent panel (kisses EMV gold chip, headlamps, front grilles)
  const rightKeyAccent = addPanel({
    pos: [14.5, 4.8, 8.0],
    size: [7.5, 6.5],
    color: '#ffebd0',
    intensity: 2.9,
    tex: softboxTex,
  });
  rightKeyAccent.lookAt(0, 1.0, 0);

  // 6. Gentle low horizon bounce ribbon on camera side (smooth lower body panel roll)
  const lowBounce = addPanel({
    pos: [0, 2.2, 16.0],
    size: [24, 2.4],
    color: '#f2f0eb',
    intensity: 1.55,
    tex: softboxTex,
  });
  lowBounce.lookAt(0, 1.2, 0);

  // 6b. Angled diagonal studio reflection strip sweeping across windshields & sloped noses
  const diagGlassStrip = addPanel({
    pos: [8.5, 9.5, 11.5],
    size: [14.0, 2.1],
    color: '#f8fbff',
    intensity: 4.4,
    tex: stripTex,
  });
  diagGlassStrip.lookAt(0, 1.4, 0);
  diagGlassStrip.rotateZ(0.42);

  // 7. Tiny high-intensity specular sparkle lights for EMV bevels, fasteners, headlamps, lugs
  const pinA = addPanel({
    pos: [6.5, 9.8, 9.2],
    size: [1.4, 1.4],
    color: '#ffffff',
    intensity: 6.2,
    tex: softboxTex,
  });
  pinA.lookAt(0, 0.5, 0);

  const pinB = addPanel({
    pos: [-7.0, 8.2, 9.8],
    size: [1.1, 1.1],
    color: '#e6f2ff',
    intensity: 5.5,
    tex: softboxTex,
  });
  pinB.lookAt(0, 0.5, 0);

  // 8. Negative-fill dark studio flags for genuine Porsche-configurator metal/clearcoat contrast
  addNegFlag({ pos: [-16, 2.2, -3.5], lookAt: [0, 1.5, 0], size: [12, 5.5], color: '#0b0e14' });
  addNegFlag({ pos: [16, 1.8, -5.0], lookAt: [0, 1.5, 0], size: [10, 4.8], color: '#0d1118' });

  // Render HDR scene to PMREM cubemap
  const rt = pmrem.fromScene(envScene, 0.018);

  // Dispose temporary geometry/materials/textures
  domeGeo.dispose();
  planeGeo.dispose();
  disposableMats.forEach((m) => m.dispose());
  softboxTex.dispose();
  stripTex.dispose();
  domeTex.dispose();
  pmrem.dispose();

  return {
    envMap: rt.texture,
    dispose() {
      rt.dispose();
    },
  };
}

/**
 * Generates clean triplanar box-projected UVs on meshes missing UV attributes
 * (prevents WebGL warnings & stretched brushed-metal/tread maps on Sculta GLBs).
 */
export function ensureBoxUVs(geometry, uvScale = 1.0) {
  if (!geometry || !geometry.attributes.position) return;
  if (!geometry.attributes.normal) {
    geometry.computeVertexNormals();
  }
  const pos = geometry.attributes.position;
  const norm = geometry.attributes.normal;
  const uvs = new Float32Array(pos.count * 2);

  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i);
    const y = pos.getY(i);
    const z = pos.getZ(i);
    const ax = Math.abs(norm.getX(i));
    const ay = Math.abs(norm.getY(i));
    const az = Math.abs(norm.getZ(i));
    let u = 0;
    let v = 0;
    if (ax >= ay && ax >= az) {
      u = z * uvScale;
      v = y * uvScale;
    } else if (ay >= ax && ay >= az) {
      u = x * uvScale;
      v = z * uvScale;
    } else {
      u = x * uvScale;
      v = y * uvScale;
    }
    uvs[i * 2] = u;
    uvs[i * 2 + 1] = v;
  }
  geometry.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
}

/**
 * Soft radial Gaussian glow sprite texture (additive headlamp/taillamp/NFC LED halo).
 */
function createHaloCanvasTexture() {
  const size = 128;
  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  const ctx = c.getContext('2d');
  const g = ctx.createRadialGradient(size / 2, size / 2, 1, size / 2, size / 2, size / 2);
  g.addColorStop(0.0, 'rgba(255, 255, 255, 1.0)');
  g.addColorStop(0.22, 'rgba(255, 255, 255, 0.58)');
  g.addColorStop(0.55, 'rgba(255, 255, 255, 0.16)');
  g.addColorStop(1.0, 'rgba(255, 255, 255, 0.0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, size, size);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

const sharedHaloTex = createHaloCanvasTexture();

export function createGlowSprite(colorHex, size = 0.6, opacity = 0.28) {
  const mat = new THREE.SpriteMaterial({
    map: sharedHaloTex,
    color: new THREE.Color(colorHex),
    transparent: true,
    opacity,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    depthTest: true,
  });
  const sprite = new THREE.Sprite(mat);
  sprite.scale.set(size, size, 1);
  sprite.renderOrder = 4;
  return sprite;
}

/**
 * Soft grounded contact-shadow AO decal resting seamlessly on the shadow-catcher floor.
 */
export function createContactShadow(texture, width, length, opacity = 0.55) {
  const mat = new THREE.MeshBasicMaterial({
    map: texture,
    transparent: true,
    opacity,
    depthWrite: false,
    color: 0xffffff,
  });
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(width, length), mat);
  mesh.rotation.x = -Math.PI / 2;
  mesh.position.y = 0.0025;
  mesh.renderOrder = -1;
  return mesh;
}

/**
 * Clones a PBR texture bundle with distinct repeat scaling so different models
 * maintain physically believable texel density (fine card grain vs large train skin).
 */
function cloneTex(tex, rx, ry) {
  if (!tex) return null;
  const t = tex.clone();
  t.wrapS = THREE.RepeatWrapping;
  t.wrapT = THREE.RepeatWrapping;
  t.repeat.set(rx, ry);
  t.needsUpdate = true;
  return t;
}

/**
 * Builds the automatic MeshPhysicalMaterial upgrade pipeline backed by textures_hd.js.
 */
export function createMaterialUpgrader(pbr = {}) {
  const cache = new Map();
  const createdTex = [];

  const track = (t) => {
    if (t) createdTex.push(t);
    return t;
  };

  const getScaledBundle = (bundle, rx, ry) => {
    if (!bundle) return {};
    return {
      map: bundle.map ? track(cloneTex(bundle.map, rx, ry)) : undefined,
      bumpMap: bundle.bumpMap ? track(cloneTex(bundle.bumpMap, rx, ry)) : undefined,
      roughnessMap: bundle.roughnessMap ? track(cloneTex(bundle.roughnessMap, rx, ry)) : undefined,
      emissiveMap: bundle.emissiveMap ? track(cloneTex(bundle.emissiveMap, rx, ry)) : undefined,
    };
  };

  // Safe albedo tint preserving Sculta color unless explicitly overridden
  const pickColor = (oldMat, fallbackHex, maxLum = 0.90) => {
    if (oldMat && oldMat.color) {
      const c = oldMat.color.clone();
      // Gently pull pure #ffffff down to #eceef1 so softbox highlights pop against #f2f0eb studio
      const l = 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b;
      if (l > maxLum) {
        c.multiplyScalar(maxLum / l);
      }
      return c;
    }
    return new THREE.Color(fallbackHex);
  };

  // Tiny helper: strip undefined map props so Three.js logs ZERO "parameter has value of undefined" warnings!
  const cleanMatOpts = (opts) => {
    const out = {};
    for (const [k, v] of Object.entries(opts)) {
      if (v !== undefined) out[k] = v;
    }
    return out;
  };
  const makePhys = (opts) => new THREE.MeshPhysicalMaterial(cleanMatOpts(opts));

  const buildMaterial = (rawName, oldMat, modelTag) => {
    const n = (rawName || '').toLowerCase();
    const isCard = modelTag === 'card';
    const isReader = modelTag === 'reader';
    const isMrt = modelTag === 'mrt';
    const isTj = modelTag === 'tj';
    const isMikro = modelTag === 'mikro';

    const common = {
      name: rawName || 'upgraded_mat',
      vertexColors: Boolean(oldMat && oldMat.vertexColors),
    };

    // 1. Gold EMV chip (brushed metallic gold!)
    if (n.includes('emv_gold') || n.includes('chip_gold') || n === 'gold') {
      const bm = getScaledBundle(pbr.brushedGold, 1.5, 1.5);
      return makePhys({
        ...common,
        color: new THREE.Color('#dab44e'),
        metalness: 0.96,
        roughness: 0.20,
        bumpMap: bm.bumpMap,
        bumpScale: 0.0025,
        roughnessMap: bm.roughnessMap,
        clearcoat: 0.22,
        clearcoatRoughness: 0.16,
        envMapIntensity: 1.9,
      });
    }

    // 2. Emerald NFC glowing LED ring & status bar
    if (n.includes('led_ring_emerald') || n.includes('led_status_bar') || n.includes('emerald_led') || n.includes('status_led')) {
      return new THREE.MeshPhysicalMaterial({
        ...common,
        color: new THREE.Color('#0c5e41'),
        emissive: new THREE.Color('#12eb97'),
        emissiveIntensity: 1.7,
        roughness: 0.14,
        metalness: 0.05,
        clearcoat: 0.9,
        clearcoatRoughness: 0.08,
        envMapIntensity: 1.2,
      });
    }

    // 3. Reader NFC glass tap pad (physical glass — canvas overlay plane added cleanly in index.html)
    if (n.includes('reader_tap_glass') || n.includes('tap_glass') || n.includes('nfc_pad')) {
      return new THREE.MeshPhysicalMaterial({
        ...common,
        color: new THREE.Color('#11161d'),
        metalness: 0.12,
        roughness: 0.14,
        clearcoat: 1.0,
        clearcoatRoughness: 0.05,
        reflectivity: 0.95,
        ior: 1.52,
        envMapIntensity: 1.45,
      });
    }

    // 3b. Side mirror reflective chrome glass (MUST stay opaque, NOT transparent window glass!)
    if (n.includes('mirror_glass')) {
      return new THREE.MeshPhysicalMaterial({
        ...common,
        color: new THREE.Color('#dde4ec'),
        metalness: 1.0,
        roughness: 0.04,
        clearcoat: 1.0,
        clearcoatRoughness: 0.02,
        envMapIntensity: 2.0,
      });
    }

    // 4. Vehicle glass & windshields (deeper automotive tint + crisp glossy reflections while keeping interiors readable!)
    if (
      n.includes('_glass') ||
      n.includes('windshield') ||
      n.includes('window_glass') ||
      n === 'glass' ||
      (n.includes('glass') && !n.includes('bezel') && !n.includes('rubber') && !n.includes('frame') && !n.includes('trim'))
    ) {
      return new THREE.MeshPhysicalMaterial({
        ...common,
        color: new THREE.Color('#0b1420'),
        transparent: true,
        opacity: isMrt ? 0.50 : isTj ? 0.48 : 0.46,
        roughness: 0.035,
        metalness: 0.24,
        reflectivity: 1.0,
        clearcoat: 1.0,
        clearcoatRoughness: 0.025,
        ior: 1.52,
        envMapIntensity: 2.35,
        depthWrite: false,
      });
    }

    // 5. Headlamp emissive lenses & DRL (translucent crystal glass on Mikrotrans so 3D chrome reflectors shine through!)
    if (n.includes('headlamp_lens') || n.includes('headlight_lens') || n.includes('drl') || n === 'headlamp') {
      if (isMikro && n.includes('headlamp_lens')) {
        return new THREE.MeshPhysicalMaterial({
          ...common,
          color: new THREE.Color('#fbf8f0'),
          emissive: new THREE.Color('#fff1cc'),
          emissiveIntensity: 0.55,
          transparent: true,
          opacity: 0.48,
          roughness: 0.05,
          metalness: 0.10,
          clearcoat: 1.0,
          clearcoatRoughness: 0.03,
          ior: 1.50,
          envMapIntensity: 1.85,
          depthWrite: false,
        });
      }
      return new THREE.MeshPhysicalMaterial({
        ...common,
        color: new THREE.Color('#f7f4eb'),
        emissive: new THREE.Color('#fff5dc'),
        emissiveIntensity: 1.9,
        roughness: 0.07,
        metalness: 0.1,
        clearcoat: 1.0,
        clearcoatRoughness: 0.04,
        envMapIntensity: 1.6,
      });
    }

    // 5b. Non-emissive painted red fuel cap ring on Mikrotrans (no taillight glow!)
    if (n.includes('fuel_cap_red')) {
      return new THREE.MeshPhysicalMaterial({
        ...common,
        color: new THREE.Color('#c72624'),
        metalness: 0.06,
        roughness: 0.36,
        clearcoat: 0.55,
        clearcoatRoughness: 0.22,
        envMapIntensity: 1.0,
      });
    }

    // 6. Taillamp / brake lamp ruby lenses
    if (n.includes('taillamp_red') || n.includes('brake_lamp') || n.includes('tail_red') || n.includes('marker_red')) {
      return new THREE.MeshPhysicalMaterial({
        ...common,
        color: new THREE.Color('#9e0f1c'),
        emissive: new THREE.Color('#ff2230'),
        emissiveIntensity: 1.45,
        roughness: 0.10,
        metalness: 0.08,
        clearcoat: 1.0,
        clearcoatRoughness: 0.05,
        envMapIntensity: 1.35,
      });
    }

    // 7. Amber turn signals
    if (n.includes('signal_amber') || n.includes('amber_lens') || n.includes('turn_amber')) {
      return new THREE.MeshPhysicalMaterial({
        ...common,
        color: new THREE.Color('#cf7100'),
        emissive: new THREE.Color('#ff9d08'),
        emissiveIntensity: 1.25,
        roughness: 0.11,
        metalness: 0.06,
        clearcoat: 1.0,
        clearcoatRoughness: 0.06,
        envMapIntensity: 1.3,
      });
    }

    // 7b. Warm-white cabin interior ceiling lights (subtly illuminate interior through glass!)
    if (n.includes('interior_light')) {
      return new THREE.MeshPhysicalMaterial({
        ...common,
        color: new THREE.Color('#fff9ee'),
        emissive: new THREE.Color('#fff5e0'),
        emissiveIntensity: 1.35,
        roughness: 0.25,
        metalness: 0.0,
        envMapIntensity: 0.8,
      });
    }
    // 7c. Ceramic insulators & graphite pantograph carbon strip
    if (n.includes('insulator')) {
      return new THREE.MeshPhysicalMaterial({
        ...common,
        color: new THREE.Color('#d2cdc4'),
        roughness: 0.30,
        metalness: 0.0,
        clearcoat: 0.85,
        clearcoatRoughness: 0.14,
        envMapIntensity: 1.15,
      });
    }
    if (n.includes('carbon')) {
      return new THREE.MeshPhysicalMaterial({
        ...common,
        color: new THREE.Color('#20242a'),
        roughness: 0.86,
        metalness: 0.12,
        envMapIntensity: 0.65,
      });
    }

    // 8. Clear reverse lamp lenses
    if (n.includes('reverse_clear') || n.includes('reverse_lens') || n.includes('taillamp_clear')) {
      return new THREE.MeshPhysicalMaterial({
        ...common,
        color: new THREE.Color('#e8edf2'),
        emissive: new THREE.Color('#d8e2ee'),
        emissiveIntensity: 0.4,
        roughness: 0.10,
        clearcoat: 1.0,
        envMapIntensity: 1.5,
      });
    }

    // 9. Smart card PVC top/back, crisp lamination core edge, relief foil & back strips
    if (n.includes('card_core_edge') || n.includes('core_edge')) {
      return new THREE.MeshPhysicalMaterial({
        ...common,
        color: new THREE.Color('#eae8e2'),
        roughness: 0.56,
        metalness: 0.0,
        envMapIntensity: 0.85,
      });
    }
    if (n.includes('card_hologram') || n.includes('hologram')) {
      return new THREE.MeshPhysicalMaterial({
        ...common,
        color: new THREE.Color('#c8dce8'),
        metalness: 0.96,
        roughness: 0.14,
        iridescence: 1.0,
        iridescenceIOR: 1.8,
        clearcoat: 1.0,
        envMapIntensity: 1.9,
      });
    }
    if (n.includes('card_emboss') || n.includes('card_relief_nfc')) {
      return new THREE.MeshPhysicalMaterial({
        ...common,
        color: new THREE.Color('#e8edf2'),
        metalness: 0.82,
        roughness: 0.22,
        clearcoat: 0.65,
        envMapIntensity: 1.6,
      });
    }
    if (n.includes('card_magstripe')) {
      return new THREE.MeshPhysicalMaterial({
        ...common,
        color: new THREE.Color('#191c22'),
        metalness: 0.25,
        roughness: 0.48,
        envMapIntensity: 0.9,
      });
    }
    if (n.includes('card_sig_strip')) {
      return new THREE.MeshPhysicalMaterial({
        ...common,
        color: new THREE.Color('#e9e8e3'),
        metalness: 0.0,
        roughness: 0.88,
        envMapIntensity: 0.6,
      });
    }
    if (n.includes('emv_substrate')) {
      return new THREE.MeshPhysicalMaterial({
        ...common,
        color: new THREE.Color('#14171c'),
        metalness: 0.15,
        roughness: 0.55,
        envMapIntensity: 0.7,
      });
    }
    if (isCard || n.includes('card_pvc') || n.includes('card_body')) {
      return new THREE.MeshPhysicalMaterial({
        ...common,
        color: n.includes('back') ? new THREE.Color('#0c3b73') : pickColor(oldMat, '#0b5cad', 0.90),
        metalness: 0.08,
        roughness: 0.24,
        clearcoat: 0.88,
        clearcoatRoughness: 0.11,
        envMapIntensity: 1.3,
      });
    }

    // 10. MRT Stainless steel ribbed body
    if (n.includes('mrt_stainless') || n.includes('stainless')) {
      const bm = getScaledBundle(pbr.brushedSteel, 0.55, 0.55);
      return makePhys({
        ...common,
        color: new THREE.Color('#cfd5dc'),
        metalness: 0.90,
        roughness: 0.26,
        bumpMap: bm.bumpMap,
        bumpScale: 0.008,
        roughnessMap: bm.roughnessMap,
        clearcoat: 0.28,
        clearcoatRoughness: 0.20,
        envMapIntensity: 1.55,
      });
    }

    // 11. Dark anodized aluminum chassis (reader body/pedestal)
    if (n.includes('reader_anodized') || n.includes('reader_pedestal') || n.includes('anodized')) {
      const bm = getScaledBundle(pbr.anodizedDark, 1.8, 1.8);
      return makePhys({
        ...common,
        color: pickColor(oldMat, '#1e242c', 0.35),
        metalness: 0.72,
        roughness: 0.36,
        bumpMap: bm.bumpMap,
        bumpScale: 0.0035,
        roughnessMap: bm.roughnessMap,
        envMapIntensity: 1.25,
      });
    }

    // 12. Brushed aluminum / chrome / rims / poles / rails / fasteners
    if (
      n.includes('chrome') ||
      n.includes('alloy_rim') ||
      n.includes('steel_rim') ||
      n.includes('rail_alum') ||
      n.includes('reader_trim_steel') ||
      n.includes('fastener') ||
      n.includes('lug') ||
      n.includes('hubcap') ||
      n.includes('threshold') ||
      n.includes('pantograph') ||
      n.includes('wiper_arm')
    ) {
      const isDarkMetal = n.includes('wiper') || n.includes('pantograph');
      const isFastener = n.includes('fastener') || n.includes('lug');
      const bm = getScaledBundle(pbr.brushedSteel, isReader ? 2.4 : 1.0, isReader ? 2.4 : 1.0);
      return makePhys({
        ...common,
        color: isDarkMetal ? new THREE.Color('#303640') : isFastener ? new THREE.Color('#e4e9f0') : new THREE.Color('#d2d7de'),
        metalness: isDarkMetal ? 0.80 : isFastener ? 0.96 : 0.94,
        roughness: isFastener ? 0.13 : n.includes('chrome') ? 0.14 : 0.24,
        bumpMap: isFastener ? undefined : bm.bumpMap,
        bumpScale: 0.003,
        roughnessMap: isFastener ? undefined : bm.roughnessMap,
        envMapIntensity: isDarkMetal ? 1.2 : isFastener ? 2.0 : 1.65,
      });
    }

    // 12b. Painted blue wheel hub dust cap
    if (n.includes('hub_cap_blue')) {
      return makePhys({
        ...common,
        color: new THREE.Color('#0c5bb5'),
        metalness: 0.25,
        roughness: 0.24,
        clearcoat: 0.9,
        clearcoatRoughness: 0.08,
        envMapIntensity: 1.35,
      });
    }

    // 13. Brake discs / inner hubs / bogie steel / forged rail wheels / metallic grille slats
    if (n.includes('brake') || n.includes('bogie') || n.includes('coupler') || n.includes('wheel_steel') || n.includes('rail_wheel') || n.includes('grille_metal')) {
      const bm = getScaledBundle(pbr.brushedSteel, 1.2, 1.2);
      const isRailWheel = n.includes('wheel_steel') || n.includes('rail_wheel');
      return makePhys({
        ...common,
        color: isRailWheel ? new THREE.Color('#3b434f') : n.includes('grille_metal') ? new THREE.Color('#5a6270') : pickColor(oldMat, '#3e4652', 0.55),
        metalness: isRailWheel ? 0.90 : 0.84,
        roughness: isRailWheel ? 0.28 : 0.34,
        bumpMap: bm.bumpMap,
        bumpScale: 0.005,
        envMapIntensity: isRailWheel ? 1.48 : 1.35,
      });
    }

    // 14. Tires (matte dark rubber + tread bump/roughness!)
    if (n.includes('tire_rubber') || n.includes('rubber_tire') || n.includes('tire')) {
      const tt = getScaledBundle(pbr.tireTread, 2.2, 2.2);
      return makePhys({
        ...common,
        color: new THREE.Color('#191c22'),
        metalness: 0.02,
        roughness: 0.88,
        bumpMap: tt.bumpMap,
        bumpScale: 0.016,
        roughnessMap: tt.roughnessMap,
        envMapIntensity: 0.55,
      });
    }

    // 15. EPDM dark rubber trim / gaskets / wipers / mullions / mudflaps / gangway / mirror arm
    if (
      n.includes('rubber') ||
      n.includes('gasket') ||
      n.includes('wiper') ||
      n.includes('mullion') ||
      n.includes('mudflap') ||
      n.includes('gangway') ||
      n.includes('mirror_arm') ||
      n.includes('mirror_housing') ||
      n.includes('underbody') ||
      n.includes('well_liner') ||
      n.includes('louver') ||
      n.includes('grille')
    ) {
      return new THREE.MeshPhysicalMaterial({
        ...common,
        color: pickColor(oldMat, '#1c2027', 0.30),
        metalness: 0.08,
        roughness: n.includes('mirror_housing') ? 0.32 : 0.74,
        clearcoat: n.includes('mirror_housing') ? 0.6 : 0.0,
        envMapIntensity: 0.75,
      });
    }

    // 16. LED destination bezels, front masks & headlamp housings (deep satin black)
    if (
      n.includes('led_bezel') ||
      n.includes('front_mask') ||
      n.includes('headlamp_housing') ||
      n.includes('reader_bezel') ||
      n.includes('led_screen')
    ) {
      return new THREE.MeshPhysicalMaterial({
        ...common,
        color: new THREE.Color('#10141a'),
        metalness: 0.26,
        roughness: n.includes('led_screen') ? 0.14 : 0.40,
        clearcoat: n.includes('reader_bezel') || n.includes('front_mask') ? 0.55 : 0.15,
        clearcoatRoughness: 0.18,
        envMapIntensity: 1.0,
      });
    }

    // 17. Interior molded seats & non-slip floor
    if (n.includes('seat')) {
      return new THREE.MeshPhysicalMaterial({
        ...common,
        color: pickColor(oldMat, isMikro ? '#2c3645' : '#124a94', 0.72),
        metalness: 0.0,
        roughness: 0.58,
        clearcoat: 0.15,
        envMapIntensity: 0.75,
      });
    }
    if (n.includes('floor') || n.includes('dash') || n.includes('interior')) {
      return new THREE.MeshPhysicalMaterial({
        ...common,
        color: pickColor(oldMat, '#343b45', 0.55),
        metalness: 0.0,
        roughness: 0.84,
        envMapIntensity: 0.55,
      });
    }

    // 18. License plate surface (clean matte backing — canvas plate decal sits flush on top)
    if (n.includes('plate_surface') || n.includes('plate')) {
      return new THREE.MeshPhysicalMaterial({
        ...common,
        color: new THREE.Color('#1a1f26'),
        metalness: 0.2,
        roughness: 0.42,
        envMapIntensity: 0.9,
      });
    }

    // 19. Exact seam-matched Mikrotrans royal blue & white clearcoat paint (zero step vs 2K livery decal!)
    if (n.includes('mikro_blue_paint')) {
      return new THREE.MeshPhysicalMaterial({
        ...common,
        color: new THREE.Color('#0757be'),
        metalness: 0.05,
        roughness: 0.24,
        clearcoat: 1.0,
        clearcoatRoughness: 0.06,
        envMapIntensity: 1.32,
      });
    }
    if (n.includes('mikro_white_paint')) {
      return new THREE.MeshPhysicalMaterial({
        ...common,
        color: new THREE.Color('#f6f6f4'),
        metalness: 0.05,
        roughness: 0.24,
        clearcoat: 1.0,
        clearcoatRoughness: 0.06,
        envMapIntensity: 1.32,
      });
    }

    // 19b. Automotive clearcoat paints (TJ white/blue, bumper, MRT navy/sky stripes)
    if (
      n.includes('paint') ||
      n.includes('bumper') ||
      n.includes('stripe') ||
      n.includes('spoiler') ||
      n.includes('fairing') ||
      n.includes('hvac') ||
      n.includes('body') ||
      n.includes('roof') ||
      isTj ||
      isMikro ||
      isMrt
    ) {
      const baseColor = pickColor(oldMat, '#eaedf1', 0.89);
      const lum = 0.2126 * baseColor.r + 0.7152 * baseColor.g + 0.0722 * baseColor.b;
      const isBlueOrDark = lum < 0.42;
      return new THREE.MeshPhysicalMaterial({
        ...common,
        color: baseColor,
        metalness: isBlueOrDark ? 0.16 : 0.05,
        roughness: n.includes('hvac') || n.includes('roof') ? 0.34 : 0.23,
        clearcoat: 1.0,
        clearcoatRoughness: n.includes('hvac') ? 0.16 : 0.06,
        envMapIntensity: 1.35,
      });
    }

    // Fallback: balanced physical satin finish keeping Sculta base color
    return new THREE.MeshPhysicalMaterial({
      ...common,
      color: pickColor(oldMat, '#c8ccd2', 0.89),
      metalness: oldMat ? oldMat.metalness : 0.1,
      roughness: oldMat ? Math.max(0.18, Math.min(0.88, oldMat.roughness)) : 0.45,
      envMapIntensity: 1.1,
    });
  };

  return {
    upgradeObject(root, modelTag) {
      const glassMeshes = [];
      const headlampMeshes = [];
      const taillampMeshes = [];
      const emeraldMeshes = [];

      root.traverse((obj) => {
        if (!obj.isMesh) return;
        obj.castShadow = true;
        obj.receiveShadow = true;

        const oldMat = obj.material;
        const matName = (oldMat && oldMat.name) || obj.name || '';
        const cacheKey = `${modelTag}::${matName}::${oldMat && oldMat.color ? oldMat.color.getHexString() : 'none'}`;

        // Ensure box UVs exist when applying PBR normal/bump/roughness textures
        const lower = matName.toLowerCase();
        if (!obj.geometry.attributes.uv && (
          lower.includes('stainless') ||
          lower.includes('anodized') ||
          lower.includes('metal') ||
          lower.includes('rim') ||
          lower.includes('gold') ||
          lower.includes('tire') ||
          lower.includes('rail') ||
          lower.includes('chrome')
        )) {
          ensureBoxUVs(obj.geometry, lower.includes('tire') ? 1.8 : 0.65);
        }

        if (!cache.has(cacheKey)) {
          cache.set(cacheKey, buildMaterial(matName, oldMat, modelTag));
        }
        const newMat = cache.get(cacheKey);
        obj.material = newMat;

        // Track special meshes for renderOrder / subtle glow halos
        if (newMat.transparent && !newMat.depthWrite && (lower.includes('glass') || (modelTag === 'mikro' && lower.includes('headlamp_lens')))) {
          obj.renderOrder = 2;
          obj.castShadow = false; // Glass panes let soft interior & reflector detail read crisply!
          if (lower.includes('glass')) glassMeshes.push(obj);
          else headlampMeshes.push(obj);
        } else if (lower.includes('headlamp_lens') || lower.includes('headlight_lens')) {
          headlampMeshes.push(obj);
        } else if (lower.includes('taillamp_red') || lower.includes('brake_lamp')) {
          taillampMeshes.push(obj);
        } else if (lower.includes('led_ring_emerald') || lower.includes('emerald_led')) {
          emeraldMeshes.push(obj);
        }
      });

      return { glassMeshes, headlampMeshes, taillampMeshes, emeraldMeshes };
    },
    dispose() {
      cache.forEach((m) => m.dispose());
      cache.clear();
      createdTex.forEach((t) => t.dispose());
      createdTex.length = 0;
    },
  };
}

/**
 * Wraps individual per-wheel meshes (Mikrotrans `wheel_fl/fr/rl/rr_*` + lugs,
 * TJ `lug_nut_*` rings) into centered pivot groups so wheels/lugs spin cleanly
 * around exact axle centers synced to travel X (never grabs merged multi-wheel buffers).
 */
export function buildWheelSpinners(root, { modelTag = '' } = {}) {
  root.updateMatrixWorld(true);
  const box = new THREE.Box3();
  const center = new THREE.Vector3();
  const map = new Map();

  const pushPart = (key, obj, radius, isAnchor = false) => {
    if (!map.has(key)) {
      map.set(key, { key, items: [], anchor: null, radius });
    }
    const g = map.get(key);
    g.items.push(obj);
    if (isAnchor) {
      box.setFromObject(obj);
      box.getCenter(center);
      g.anchor = center.clone();
      g.radius = radius;
    }
  };

  if (modelTag === 'mikro') {
    root.traverse((obj) => {
      if (!obj.isMesh) return;
      const name = obj.name || (obj.parent && obj.parent.name) || '';
      const mw = name.match(/^wheel_(fl|fr|rl|rr)_(tire|rim|cap)$/i);
      if (mw) {
        pushPart(mw[1].toLowerCase(), obj, 0.29, mw[2].toLowerCase() === 'tire');
        return;
      }
      const ml = name.match(/^(fl|fr|rl|rr)_lugs_/i);
      if (ml) {
        pushPart(ml[1].toLowerCase(), obj, 0.29, false);
      }
    });
  } else if (modelTag === 'tj') {
    // Tires & rims are merged across all 4 wheels; spin all 40 individual lug nuts cleanly around exact axle centers!
    const anchors = {
      fl: new THREE.Vector3(3.30, 0.49, 1.202),
      fr: new THREE.Vector3(3.30, 0.49, -1.202),
      rl: new THREE.Vector3(-2.75, 0.49, 1.162),
      rr: new THREE.Vector3(-2.75, 0.49, -1.162),
    };
    root.traverse((obj) => {
      if (!obj.isMesh) return;
      const name = obj.name || (obj.parent && obj.parent.name) || '';
      if (!/^lug_nut_/i.test(name)) return;
      box.setFromObject(obj);
      box.getCenter(center);
      const localC = root.worldToLocal(center.clone());
      const key = `${localC.x > 0 ? 'f' : 'r'}${localC.z > 0 ? 'l' : 'r'}`;
      if (!map.has(key)) {
        const wAnchor = root.localToWorld(anchors[key].clone());
        map.set(key, { key, items: [], anchor: wAnchor, radius: 0.49 });
      }
      map.get(key).items.push(obj);
    });
  }

  const spinners = [];
  for (const group of map.values()) {
    if (!group.items.length || !group.anchor) continue;
    const pivot = new THREE.Group();
    const localCenter = root.worldToLocal(group.anchor.clone());
    pivot.position.copy(localCenter);
    root.add(pivot);
    pivot.updateMatrixWorld(true);
    for (const mesh of group.items) {
      pivot.attach(mesh);
    }
    spinners.push({ pivot, radius: group.radius });
  }

  return spinners;
}
