import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import {
  createStudioEnvironment,
  createMaterialUpgrader,
  createGlowSprite,
  createContactShadow,
  buildWheelSpinners,
} from './scene_env.js';
import {
  setMaxAnisotropy,
  createCardPBR,
  createReaderPadPBR,
  createMikrotransLiveryPBR,
  createLedMatrixPBR,
  createBrushedMetalPBR,
  createTireTreadPBR,
  createConcretePBR,
  createPlateTexture,
  createContactShadowTexture,
} from './textures_hd.js';
import type { Lang } from '../../../types';

interface StoryBeat {
  kicker: string;
  title: string;
  body: string;
  chip: string;
  chipTone: '' | 'emerald' | 'blue';
}

const STUDIO_BG_HEX = '#f2f0eb';

const MOUNT_CFG = {
  card: {
    size: { w: 0.856, h: 0.54 },
    cornerRadius: 0.032,
    topY: 0.00908,
    chipBox: { xMin: -0.31425, xMax: -0.16975, zMin: -0.07325, zMax: 0.04525 },
  },
  reader: {
    padSize: [0.668, 0.668] as [number, number],
    padTopY: 0.2466,
    padCenter: [0.0, -0.02] as [number, number],
    ringTopY: 0.253,
  },
  mrt: {
    viaductY: 3.28,
    railZ: -4.6,
    railSpacing: 1.2,
    wheelBottomY: 0.025,
    ledFront: {
      pos: [5.7474, 2.7212, 0.0] as [number, number, number],
      w: 1.3,
      h: 0.135,
      rakeZ: 0.47,
    },
  },
  tj: {
    laneZ: -14.2,
    ledFront: [5.798, 2.79, 0.0, 1.785, 0.304, Math.PI / 2] as const,
    ledSideR: [2.68, 2.775, 1.232, 2.05, 0.3, 0] as const,
    ledSideL: [2.68, 2.775, -1.232, 2.05, 0.3, Math.PI] as const,
    plateFront: [5.986, 0.73, 0.0, 0.452, 0.136, Math.PI / 2] as const,
    plateRear: [-5.986, 0.62, 0.0, 0.452, 0.136, -Math.PI / 2] as const,
  },
  mikro: {
    laneZ: -2.0,
    panelW: 3.56,
    panelH: 0.805,
    panelYMin: 0.335,
    panelYCenter: 0.7375,
    panelZ: 0.8255,
    xMin: -1.8,
    splitTopX: 0.16,
    splitBotX: 0.46,
    creaseY: 1.06,
    doorSeamX: 0.57,
    wheels: [
      { x: -0.94, y: 0.29, r: 0.345 },
      { x: 1.16, y: 0.29, r: 0.345 },
    ],
    plateFront: [2.011, 0.468, 0.0, 0.405, 0.114, Math.PI / 2] as const,
    plateRear: [-1.947, 0.775, 0.0, 0.405, 0.114, -Math.PI / 2] as const,
  },
};

const clamp = (v: number, lo = 0, hi = 1) => Math.max(lo, Math.min(hi, v));
const seg = (p: number, a: number, b: number) => clamp((p - a) / (b - a));
const ease = (t: number) =>
  t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const mix6 = (a: readonly number[], b: readonly number[], t: number) =>
  a.map((v, i) => lerp(v, b[i], t));

const BEAT_ANCHORS = [0.11, 0.34, 0.54, 0.74, 0.98];

export interface Tutorial3DStoryProps {
  lang: Lang;
}

export default function Tutorial3DStory({ lang }: Tutorial3DStoryProps) {
  const { t } = useTranslation();
  const driverRef = useRef<HTMLDivElement | null>(null);
  const trackRef = useRef<HTMLDivElement | null>(null);
  const stickyRef = useRef<HTMLDivElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  const [ready, setReady] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [beatIdx, setBeatIdx] = useState(0);
  const [cueHidden, setCueHidden] = useState(false);
  const [chipShown, setChipShown] = useState(false);
  const [typedTitle, setTypedTitle] = useState('');
  const [typedBody, setTypedBody] = useState('');
  const [cursorStage, setCursorStage] = useState<'none' | 'title' | 'body'>('none');

  const rawBeats = t('tutorial.storyBeats', { returnObjects: true }) as unknown;
  const beats: StoryBeat[] = Array.isArray(rawBeats) ? (rawBeats as StoryBeat[]) : [];
  const activeBeat = beats[beatIdx] ?? beats[0];

  // Time-based auto-completing typewriter (~560 ms total, never stuck half-typed)
  useEffect(() => {
    const b = beats[beatIdx];
    if (!b) return;

    const reduced =
      typeof window !== 'undefined' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    if (reduced) {
      setTypedTitle(b.title);
      setTypedBody(b.body);
      setCursorStage('none');
      return;
    }

    setTypedTitle('');
    setTypedBody('');
    setCursorStage('title');

    const tLen = b.title.length;
    const bLen = b.body.length;
    const tDur = 190;
    const bDur = 370;
    const t0 = performance.now();

    const timer = window.setInterval(() => {
      const elapsed = performance.now() - t0;
      if (elapsed < tDur) {
        const pos = Math.min(tLen, Math.ceil((elapsed / tDur) * tLen));
        setTypedTitle(b.title.slice(0, pos));
      } else if (elapsed < tDur + bDur) {
        setTypedTitle(b.title);
        setCursorStage('body');
        const pos = Math.min(bLen, Math.ceil(((elapsed - tDur) / bDur) * bLen));
        setTypedBody(b.body.slice(0, pos));
      } else {
        setTypedTitle(b.title);
        setTypedBody(b.body);
        setCursorStage('none');
        window.clearInterval(timer);
      }
    }, 16);

    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [beatIdx, lang]);

  // Mount Three.js WebGL studio scene
  useEffect(() => {
    const driver = driverRef.current;
    const stageEl = stageRef.current;
    const canvas = canvasRef.current;
    if (!driver || !stageEl || !canvas) return;

    let disposed = false;
    let rafId = 0;
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({
        canvas,
        antialias: true,
        powerPreference: 'high-performance',
      });
    } catch {
      setLoadError(true);
      return;
    }

    renderer.setPixelRatio(Math.min(Math.max(window.devicePixelRatio || 1, 1.5), 2));
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.VSMShadowMap;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.04;
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    setMaxAnisotropy(renderer.capabilities.getMaxAnisotropy());

    const scene = new THREE.Scene();
    scene.background = new THREE.Color(STUDIO_BG_HEX);
    const fogColor = new THREE.Color().setRGB(1.929, 1.708, 1.329);
    scene.fog = new THREE.Fog(fogColor, 28, 66);

    const studioEnv = createStudioEnvironment(renderer);
    scene.environment = studioEnv.envMap;

    const camera = new THREE.PerspectiveCamera(36, 1, 0.08, 180);
    camera.position.set(1.48, 1.54, 2.46);

    const hemi = new THREE.HemisphereLight('#f6f8fc', '#d8d2c7', 0.62);
    scene.add(hemi);

    const key = new THREE.DirectionalLight('#fff6e8', 2.05);
    key.position.set(5.5, 22, 6.5);
    key.castShadow = true;
    const shadowRes = Math.min(2048, renderer.capabilities.maxTextureSize || 2048);
    key.shadow.mapSize.set(shadowRes, shadowRes);
    key.shadow.camera.near = 2;
    key.shadow.camera.far = 56;
    key.shadow.camera.left = -4;
    key.shadow.camera.right = 4;
    key.shadow.camera.top = 4;
    key.shadow.camera.bottom = -4;
    key.shadow.bias = -0.0005;
    key.shadow.normalBias = 0.022;
    key.shadow.radius = 6.5;
    key.shadow.blurSamples = 16;
    scene.add(key);
    scene.add(key.target);

    const rim = new THREE.DirectionalLight('#cfe4ff', 0.92);
    rim.position.set(-14, 9, -12);
    scene.add(rim);

    const bounceFill = new THREE.DirectionalLight('#f4eee4', 0.45);
    bounceFill.position.set(-8, 4, 14);
    scene.add(bounceFill);

    const shadowCatcher = new THREE.Mesh(
      new THREE.PlaneGeometry(180, 180),
      new THREE.ShadowMaterial({ color: '#1a202c', opacity: 0.14, transparent: true })
    );
    shadowCatcher.rotation.x = -Math.PI / 2;
    shadowCatcher.position.y = 0;
    shadowCatcher.receiveShadow = true;
    scene.add(shadowCatcher);

    const brushedSteelPBR = createBrushedMetalPBR({ baseHex: '#cfd5dc', direction: 'horizontal', scale: 1 });
    const brushedGoldPBR = createBrushedMetalPBR({ baseHex: '#dab44e', direction: 'horizontal', scale: 1.5 });
    const anodizedDarkPBR = createBrushedMetalPBR({ baseHex: '#20262e', direction: 'horizontal', scale: 2 });
    const tireTreadPBR = createTireTreadPBR();
    const concretePBR = createConcretePBR();
    const contactShadowTex = createContactShadowTexture();

    const matUpgrader = createMaterialUpgrader({
      brushedSteel: brushedSteelPBR,
      brushedGold: brushedGoldPBR,
      anodizedDark: anodizedDarkPBR,
      tireTread: tireTreadPBR,
    });

    const ownedTextures: THREE.Texture[] = [];
    const trackTex = <T extends THREE.Texture | undefined>(tex: T): T => {
      if (tex) ownedTextures.push(tex);
      return tex;
    };

    const repConcrete = (tex: THREE.Texture | undefined, rx: number, ry: number) => {
      if (!tex) return undefined;
      const cloned = tex.clone();
      cloned.wrapS = THREE.RepeatWrapping;
      cloned.wrapT = THREE.RepeatWrapping;
      cloned.repeat.set(rx, ry);
      cloned.needsUpdate = true;
      return trackTex(cloned);
    };

    // Viaduct for MRT Beat 2
    const viaductGroup = new THREE.Group();
    const deckMat = new THREE.MeshPhysicalMaterial({
      color: new THREE.Color('#e7e3db'),
      map: repConcrete(concretePBR.map, 14, 1.4),
      bumpMap: repConcrete(concretePBR.bumpMap, 14, 1.4),
      bumpScale: 0.015,
      roughnessMap: repConcrete(concretePBR.roughnessMap, 14, 1.4),
      roughness: 0.86,
      metalness: 0.02,
      envMapIntensity: 0.72,
    });
    const deck = new THREE.Mesh(new THREE.BoxGeometry(92, 0.44, 3.35), deckMat);
    deck.position.set(2, 2.98, MOUNT_CFG.mrt.railZ);
    deck.castShadow = true;
    deck.receiveShadow = true;
    viaductGroup.add(deck);

    const curbGeo = new THREE.BoxGeometry(92, 0.16, 0.14);
    [-1.6, 1.6].forEach((cz) => {
      const curb = new THREE.Mesh(curbGeo, deckMat);
      curb.position.set(2, 3.24, MOUNT_CFG.mrt.railZ + cz);
      curb.castShadow = true;
      curb.receiveShadow = true;
      viaductGroup.add(curb);
    });

    const railMat = new THREE.MeshPhysicalMaterial({
      color: new THREE.Color('#5a626e'),
      metalness: 0.86,
      roughness: 0.28,
      envMapIntensity: 1.35,
    });
    const halfGauge = MOUNT_CFG.mrt.railSpacing * 0.5;
    [-halfGauge, halfGauge].forEach((rz) => {
      const rail = new THREE.Mesh(new THREE.BoxGeometry(92, 0.08, 0.085), railMat);
      rail.position.set(2, 3.24, MOUNT_CFG.mrt.railZ + rz);
      viaductGroup.add(rail);
    });

    const pierMat = new THREE.MeshPhysicalMaterial({
      color: new THREE.Color('#e3dfd6'),
      map: repConcrete(concretePBR.map, 1.8, 2.4),
      bumpMap: repConcrete(concretePBR.bumpMap, 1.8, 2.4),
      bumpScale: 0.012,
      roughness: 0.88,
      metalness: 0.02,
      envMapIntensity: 0.65,
    });
    [-22, -9.5, 4.5, 29.0, 41.0].forEach((px) => {
      const pillar = new THREE.Mesh(new THREE.CylinderGeometry(0.42, 0.5, 2.82, 24), pierMat);
      pillar.position.set(px, 1.41, MOUNT_CFG.mrt.railZ);
      pillar.castShadow = true;
      pillar.receiveShadow = true;
      viaductGroup.add(pillar);
      const ao = createContactShadow(contactShadowTex, 1.9, 1.9, 0.3);
      ao.position.set(px, 0.002, MOUNT_CFG.mrt.railZ);
      viaductGroup.add(ao);
    });
    scene.add(viaductGroup);

    const makeLaneHairlines = (width: number, depth: number, centerX: number, centerZ: number) => {
      const g = new THREE.Group();
      const lineMat = new THREE.MeshBasicMaterial({
        color: '#2c3440',
        transparent: true,
        opacity: 0.14,
        depthWrite: false,
      });
      const lineGeo = new THREE.PlaneGeometry(width, 0.032);
      [-depth * 0.5, depth * 0.5].forEach((dz) => {
        const ln = new THREE.Mesh(lineGeo, lineMat);
        ln.rotation.x = -Math.PI / 2;
        ln.position.set(centerX, 0.003, centerZ + dz);
        g.add(ln);
      });
      return g;
    };
    const brtGuides = makeLaneHairlines(86, 3.3, 12, MOUNT_CFG.tj.laneZ);
    const mikroGuides = makeLaneHairlines(44, 2.35, 19, MOUNT_CFG.mikro.laneZ);
    scene.add(brtGuides);
    scene.add(mikroGuides);

    const readerShadowAO = createContactShadow(contactShadowTex, 1.56, 1.62, 0.48);
    readerShadowAO.position.set(0, -0.354, 0);
    scene.add(readerShadowAO);

    const mrtShadowAO = createContactShadow(contactShadowTex, 14.4, 2.65, 0.42);
    mrtShadowAO.position.set(-18, 3.208, MOUNT_CFG.mrt.railZ);
    scene.add(mrtShadowAO);

    const tjShadowAO = createContactShadow(contactShadowTex, 13.6, 3.15, 0.52);
    tjShadowAO.position.set(-2.2, 0.0025, MOUNT_CFG.tj.laneZ);
    scene.add(tjShadowAO);

    const mikroShadowAO = createContactShadow(contactShadowTex, 4.95, 2.25, 0.54);
    mikroShadowAO.position.set(17.6, 0.0025, MOUNT_CFG.mikro.laneZ);
    scene.add(mikroShadowAO);

    const rippleRing = new THREE.Mesh(
      new THREE.RingGeometry(0.32, 0.4, 64),
      new THREE.MeshBasicMaterial({
        color: '#10c981',
        transparent: true,
        opacity: 0,
        side: THREE.DoubleSide,
        depthWrite: false,
      })
    );
    rippleRing.rotation.x = -Math.PI / 2;
    rippleRing.position.set(
      MOUNT_CFG.reader.padCenter[0],
      MOUNT_CFG.reader.ringTopY + 0.003,
      MOUNT_CFG.reader.padCenter[1]
    );
    rippleRing.renderOrder = 3;
    scene.add(rippleRing);

    const attachLensHalos = (
      root: THREE.Object3D,
      meshes: THREE.Mesh[],
      colorHex: string,
      size: number,
      opacity: number
    ) => {
      const box = new THREE.Box3();
      const c = new THREE.Vector3();
      const localC = new THREE.Vector3();
      root.updateMatrixWorld(true);
      meshes.forEach((m) => {
        box.setFromObject(m);
        if (box.isEmpty()) return;
        const s = box.getSize(new THREE.Vector3());
        if (s.z > 0.75 || s.x > 1.2) return;
        box.getCenter(c);
        localC.copy(root.worldToLocal(c.clone()));
        const sprite = createGlowSprite(colorHex, size, opacity);
        sprite.position.copy(localC);
        root.add(sprite);
      });
    };

    const addPlateDecal = (
      parent: THREE.Object3D,
      spec: readonly [number, number, number, number, number, number],
      text: string,
      subText: string
    ) => {
      const tex = trackTex(createPlateTexture(text, subText));
      const [x, y, z, w, h, rotY = 0] = spec;
      const mesh = new THREE.Mesh(
        new THREE.PlaneGeometry(w, h),
        new THREE.MeshPhysicalMaterial({
          map: tex,
          roughness: 0.34,
          metalness: 0.14,
          clearcoat: 0.5,
          envMapIntensity: 1.0,
          polygonOffset: true,
          polygonOffsetFactor: -1,
          polygonOffsetUnits: -1,
        })
      );
      mesh.position.set(x, y, z);
      mesh.rotation.y = rotY;
      parent.add(mesh);
    };

    const addLedDecal = (
      parent: THREE.Object3D,
      spec: readonly [number, number, number, number, number, number],
      pbrBundle: { map: THREE.CanvasTexture; emissiveMap: THREE.CanvasTexture },
      emissiveIntensity = 1.6
    ) => {
      const [x, y, z, w, h, rotY = 0] = spec;
      const mat = new THREE.MeshStandardMaterial({
        map: trackTex(pbrBundle.map),
        emissive: new THREE.Color('#ffffff'),
        emissiveMap: trackTex(pbrBundle.emissiveMap),
        emissiveIntensity,
        roughness: 0.22,
        metalness: 0.08,
        toneMapped: true,
        polygonOffset: true,
        polygonOffsetFactor: -1,
        polygonOffsetUnits: -1,
      });
      const mesh = new THREE.Mesh(new THREE.PlaneGeometry(w, h), mat);
      mesh.position.set(x, y, z);
      mesh.rotation.y = rotY;
      parent.add(mesh);
    };

    const makeRoundedRectGeo = (w: number, h: number, r: number, segs = 12) => {
      const hw = w / 2;
      const hh = h / 2;
      const s = new THREE.Shape();
      s.moveTo(-hw + r, -hh);
      s.lineTo(hw - r, -hh);
      s.quadraticCurveTo(hw, -hh, hw, -hh + r);
      s.lineTo(hw, hh - r);
      s.quadraticCurveTo(hw, hh, hw - r, hh);
      s.lineTo(-hw + r, hh);
      s.quadraticCurveTo(-hw, hh, -hw, hh - r);
      s.lineTo(-hw, -hh + r);
      s.quadraticCurveTo(-hw, -hh, -hw + r, -hh);
      const geo = new THREE.ShapeGeometry(s, segs);
      const pos = geo.attributes.position;
      const uv = geo.attributes.uv;
      for (let i = 0; i < pos.count; i++) {
        uv.setXY(i, (pos.getX(i) + hw) / w, (pos.getY(i) + hh) / h);
      }
      uv.needsUpdate = true;
      return geo;
    };

    const loader = new GLTFLoader();
    const models: Partial<Record<'card' | 'reader' | 'mrt' | 'tj' | 'mikro', THREE.Group>> = {};
    const wheelSpinners = {
      mrt: [] as ReturnType<typeof buildWheelSpinners>,
      tj: [] as ReturnType<typeof buildWheelSpinners>,
      mikro: [] as ReturnType<typeof buildWheelSpinners>,
    };
    let gatePedestal: THREE.Group | null = null;
    let readerGlow: THREE.Mesh<THREE.PlaneGeometry, THREE.MeshBasicMaterial> | null = null;
    const lastPosX = { mrt: -18, tj: -2.2, mikro: 17.6 };

    const spinWheels = (list: ReturnType<typeof buildWheelSpinners>, deltaX: number) => {
      if (!list || Math.abs(deltaX) < 1e-6) return;
      for (const w of list) {
        w.pivot.rotation.z -= deltaX / Math.max(0.18, w.radius);
      }
    };

    const camPos = new THREE.Vector3();
    const camLook = new THREE.Vector3();
    const lightOffset = new THREE.Vector3(5.5, 22, 6.5);
    let lastFrustum = -1;
    let lastBeatSent = -1;
    let lastCueHidden = false;
    let lastChipShown = false;

    const updateShadowFrustum = (tx: number, ty: number, tz: number, halfExtent: number) => {
      key.target.position.set(tx, ty, tz);
      key.position.set(tx + lightOffset.x, ty + lightOffset.y, tz + lightOffset.z);
      key.target.updateMatrixWorld();
      if (Math.abs(halfExtent - lastFrustum) > 0.25) {
        lastFrustum = halfExtent;
        key.shadow.camera.left = -halfExtent;
        key.shadow.camera.right = halfExtent;
        key.shadow.camera.top = halfExtent;
        key.shadow.camera.bottom = -halfExtent;
        key.shadow.camera.near = 2;
        key.shadow.camera.far = 56;
        key.shadow.camera.updateProjectionMatrix();
      }
    };

    const applyScene = (p: number, nowMs: number) => {
      if (!models.card || !models.reader || !models.mrt || !models.tj || !models.mikro) return;

      const nextCueHidden = p > 0.045;
      if (nextCueHidden !== lastCueHidden) {
        lastCueHidden = nextCueHidden;
        setCueHidden(nextCueHidden);
      }

      const nextBeat = p < 0.2 ? 0 : p < 0.42 ? 1 : p < 0.62 ? 2 : p < 0.82 ? 3 : 4;
      if (nextBeat !== lastBeatSent) {
        lastBeatSent = nextBeat;
        setBeatIdx(nextBeat);
      }

      const nextChipShown = p > 0.085;
      if (nextChipShown !== lastChipShown) {
        lastChipShown = nextChipShown;
        setChipShown(nextChipShown);
      }

      // 1. Card tap + hover breathing
      const tapT = ease(seg(p, 0.03, 0.14));
      const idleAmt = reduced ? 0 : 1 - seg(p, 0.0, 0.05);
      const bobY = Math.sin(nowMs * 0.0022) * 0.032 * idleAmt;
      const tiltBob = Math.sin(nowMs * 0.0017) * 0.035 * idleAmt;

      models.card.position.set(
        lerp(0.18, 0.0, tapT),
        lerp(0.72, 0.266, tapT) + bobY,
        lerp(0.12, MOUNT_CFG.reader.padCenter[1], tapT)
      );
      models.card.rotation.set(
        lerp(0.32, 0.0, tapT) + tiltBob,
        lerp(-0.26, -0.14, tapT),
        lerp(-0.14, 0.0, tapT) + tiltBob * 0.6
      );

      const rip = seg(p, 0.11, 0.23);
      rippleRing.scale.setScalar(0.5 + rip * 2.3);
      (rippleRing.material as THREE.MeshBasicMaterial).opacity =
        rip > 0 && rip < 1 ? Math.sin(rip * Math.PI) * 0.88 : 0;

      if (readerGlow) {
        const pulse = reduced ? 1 : 0.88 + 0.14 * Math.sin(nowMs * 0.0032);
        const dimWhenLanded = 1 - tapT * 0.82;
        readerGlow.material.opacity =
          (0.28 * dimWhenLanded + (rip > 0 && rip < 1 ? Math.sin(rip * Math.PI) * 0.18 : 0)) *
          pulse;
      }

      const showReader = seg(p, 0.22, 0.3) < 1;
      models.reader.visible = showReader;
      if (gatePedestal) gatePedestal.visible = showReader;
      models.card.visible = showReader;
      readerShadowAO.visible = showReader;

      viaductGroup.visible = p >= 0.16 && p <= 0.44;
      brtGuides.visible = (p >= 0.4 && p <= 0.63) || p >= 0.79;
      mikroGuides.visible = p >= 0.57 && p <= 0.8;

      // 2. MRT weaves across viaduct
      const mrtIn = ease(seg(p, 0.16, 0.36));
      const mrtOut = ease(seg(p, 0.4, 0.56));
      const mrtX = -22 + mrtIn * 21.5 + mrtOut * 42;
      models.mrt.visible = p >= 0.16 && p <= 0.54;
      mrtShadowAO.visible = models.mrt.visible;
      spinWheels(wheelSpinners.mrt, mrtX - lastPosX.mrt);
      lastPosX.mrt = mrtX;
      models.mrt.position.x = mrtX;
      mrtShadowAO.position.x = mrtX;

      // 3. TransJakarta revealed, rides clear off right, returns for LED finale
      const tjDriveOut = ease(seg(p, 0.59, 0.72));
      const tjReturn = ease(seg(p, 0.79, 0.94));
      const showTj = (p >= 0.4 && p <= 0.71) || p >= 0.79;
      models.tj.visible = showTj;
      tjShadowAO.visible = showTj;
      const tjX = p < 0.79 ? lerp(-2.2, 36.0, tjDriveOut) : lerp(36.0, 22.0, tjReturn);
      spinWheels(wheelSpinners.tj, tjX - lastPosX.tj);
      lastPosX.tj = tjX;
      models.tj.position.x = tjX;
      models.tj.position.z = MOUNT_CFG.tj.laneZ;
      tjShadowAO.position.x = tjX;

      // 4. Mikrotrans glides into hero lane
      const mIn = ease(seg(p, 0.58, 0.72));
      const mX = lerp(28.0, 17.6, mIn);
      models.mikro.visible = p >= 0.56 && p <= 0.81;
      mikroShadowAO.visible = models.mikro.visible;
      spinWheels(wheelSpinners.mikro, mX - lastPosX.mikro);
      lastPosX.mikro = mX;
      models.mikro.position.x = mX;
      models.mikro.position.z = MOUNT_CFG.mikro.laneZ;
      mikroShadowAO.position.x = mX;

      // 5. Continuous single-take camera spline
      const K0 = [1.48, 1.54, 2.46, 0.0, 0.2, -0.02];
      const K1 = [4.9, 5.55, 14.8, -0.5, 4.85, MOUNT_CFG.mrt.railZ];
      const K2 = [13.2, 2.85, -4.6, -0.8, 1.7, MOUNT_CFG.tj.laneZ];
      const K3 = [20.6, 1.56, 4.35, 17.6, 0.96, MOUNT_CFG.mikro.laneZ];
      const K4 = [34.2, 3.7, -6.8, 26.1, 2.3, MOUNT_CFG.tj.laneZ + 0.4];

      let cur = mix6(K0, K1, ease(seg(p, 0.18, 0.34)));
      cur = mix6(cur, K2, ease(seg(p, 0.4, 0.55)));
      cur = mix6(cur, K3, ease(seg(p, 0.6, 0.76)));
      cur = mix6(cur, K4, ease(seg(p, 0.8, 0.96)));

      camPos.set(cur[0], cur[1], cur[2]);
      camLook.set(cur[3], cur[4], cur[5]);
      camera.position.copy(camPos);
      camera.lookAt(camLook);

      shadowCatcher.position.y = showReader && p < 0.2 ? -0.356 : 0;

      const shadowAnchors: Array<[number, number, number, number]> = [
        [0, 0.15, 0, 2.2],
        [mrtX, 2.5, MOUNT_CFG.mrt.railZ, 12.5],
        [tjX + 1.0, 1.4, MOUNT_CFG.tj.laneZ, 9.2],
        [mX, 0.8, MOUNT_CFG.mikro.laneZ, 4.6],
        [tjX + 3.0, 2.0, MOUNT_CFG.tj.laneZ, 7.8],
      ];
      const sa = shadowAnchors[nextBeat];
      updateShadowFrustum(sa[0], sa[1], sa[2], sa[3]);
    };

    const resize = () => {
      // Lock track & sticky stage to exact driver pixel height so scrolling ALWAYS works inside flex modals
      const dh = Math.max(320, driver.clientHeight);
      if (trackRef.current) {
        trackRef.current.style.height = `${Math.round(dh * 4.8)}px`;
      }
      if (stickyRef.current) {
        stickyRef.current.style.height = `${dh}px`;
      }
      const w = stageEl.clientWidth || 390;
      const h = stageEl.clientHeight || 260;
      renderer.setSize(w, h, false);
      camera.aspect = w / h;
      camera.fov =
        camera.aspect < 1.2
          ? Math.min(56, 36 * (1.22 / Math.max(0.65, camera.aspect)))
          : 36;
      camera.updateProjectionMatrix();
    };
    const ro = new ResizeObserver(resize);
    ro.observe(driver);
    ro.observe(stageEl);
    resize();

    let targetP = 0;
    let smoothP = 0;
    const onScroll = () => {
      const max = driver.scrollHeight - driver.clientHeight;
      targetP = max > 0 ? clamp(driver.scrollTop / max) : 0;
    };
    driver.addEventListener('scroll', onScroll, { passive: true });

    const tick = (nowMs: number) => {
      if (disposed) return;
      const diff = targetP - smoothP;
      smoothP = Math.abs(diff) > 0.0005 ? smoothP + diff * 0.14 : targetP;
      applyScene(smoothP, nowMs || performance.now());
      renderer.render(scene, camera);
      rafId = window.requestAnimationFrame(tick);
    };

    const baseUrl = `${import.meta.env.BASE_URL}tutorial-3d/models/`;
    const files: Array<['card' | 'reader' | 'mrt' | 'tj' | 'mikro', string]> = [
      ['card', `${baseUrl}smart_card.glb`],
      ['reader', `${baseUrl}card_reader.glb`],
      ['mrt', `${baseUrl}mrt_ratangga.glb`],
      ['tj', `${baseUrl}transjakarta_brt.glb`],
      ['mikro', `${baseUrl}mikrotrans_jaklingko.glb`],
    ];

    Promise.all(
      files.map(
        ([keyName, url]) =>
          new Promise<void>((resolve, reject) => {
            loader.load(
              url,
              (gltf) => {
                models[keyName] = gltf.scene;
                resolve();
              },
              undefined,
              reject
            );
          })
      )
    )
      .then(() => {
        if (disposed) return;
        const card = models.card!;
        const reader = models.reader!;
        const mrt = models.mrt!;
        const tj = models.tj!;
        const mikro = models.mikro!;

        matUpgrader.upgradeObject(card, 'card');
        matUpgrader.upgradeObject(reader, 'reader');
        const mrtMeta = matUpgrader.upgradeObject(mrt, 'mrt');
        const tjMeta = matUpgrader.upgradeObject(tj, 'tj');
        const mikroMeta = matUpgrader.upgradeObject(mikro, 'mikro');

        // 1. Reader & graphite plinth
        reader.position.set(0, 0, 0);
        const padPBR = createReaderPadPBR();
        trackTex(padPBR.map);
        trackTex(padPBR.bumpMap);
        trackTex(padPBR.roughnessMap);
        trackTex(padPBR.emissiveMap);
        const padOverlay = new THREE.Mesh(
          makeRoundedRectGeo(MOUNT_CFG.reader.padSize[0], MOUNT_CFG.reader.padSize[1], 0.094, 16),
          new THREE.MeshPhysicalMaterial({
            map: padPBR.map,
            bumpMap: padPBR.bumpMap,
            bumpScale: 0.003,
            roughnessMap: padPBR.roughnessMap,
            emissive: new THREE.Color('#22d396'),
            emissiveMap: padPBR.emissiveMap,
            emissiveIntensity: 0.9,
            roughness: 0.11,
            metalness: 0.08,
            clearcoat: 1.0,
            clearcoatRoughness: 0.06,
            envMapIntensity: 1.6,
          })
        );
        padOverlay.rotation.x = -Math.PI / 2;
        padOverlay.position.set(
          MOUNT_CFG.reader.padCenter[0],
          MOUNT_CFG.reader.padTopY,
          MOUNT_CFG.reader.padCenter[1]
        );
        reader.add(padOverlay);

        // Flat horizontal emerald glow ring below landed card
        const glowCanvas = document.createElement('canvas');
        glowCanvas.width = 256;
        glowCanvas.height = 256;
        const gctx = glowCanvas.getContext('2d');
        if (gctx) {
          const grd = gctx.createRadialGradient(128, 128, 52, 128, 128, 128);
          grd.addColorStop(0.0, 'rgba(34,211,150,0.0)');
          grd.addColorStop(0.45, 'rgba(34,211,150,0.52)');
          grd.addColorStop(0.75, 'rgba(34,211,150,0.16)');
          grd.addColorStop(1.0, 'rgba(34,211,150,0.0)');
          gctx.fillStyle = grd;
          gctx.fillRect(0, 0, 256, 256);
        }
        const glowTex = trackTex(new THREE.CanvasTexture(glowCanvas));
        readerGlow = new THREE.Mesh(
          new THREE.PlaneGeometry(1.16, 1.16),
          new THREE.MeshBasicMaterial({
            map: glowTex,
            transparent: true,
            opacity: 0.28,
            blending: THREE.AdditiveBlending,
            depthWrite: false,
          })
        );
        readerGlow.rotation.x = -Math.PI / 2;
        readerGlow.position.set(
          MOUNT_CFG.reader.padCenter[0],
          MOUNT_CFG.reader.ringTopY + 0.001,
          MOUNT_CFG.reader.padCenter[1]
        );
        readerGlow.renderOrder = 1;
        reader.add(readerGlow);
        scene.add(reader);

        const plinthProfile = [
          new THREE.Vector2(0.0, -0.355),
          new THREE.Vector2(0.36, -0.355),
          new THREE.Vector2(0.41, -0.342),
          new THREE.Vector2(0.43, -0.315),
          new THREE.Vector2(0.405, -0.055),
          new THREE.Vector2(0.425, -0.03),
          new THREE.Vector2(0.445, -0.004),
          new THREE.Vector2(0.0, -0.004),
        ];
        gatePedestal = new THREE.Group();
        const plinthBody = new THREE.Mesh(
          new THREE.LatheGeometry(plinthProfile, 64),
          new THREE.MeshPhysicalMaterial({
            color: '#343c48',
            metalness: 0.72,
            roughness: 0.28,
            bumpMap: anodizedDarkPBR.bumpMap,
            bumpScale: 0.0025,
            clearcoat: 0.35,
            clearcoatRoughness: 0.26,
            envMapIntensity: 1.45,
          })
        );
        plinthBody.scale.set(1.06, 1.0, 1.14);
        plinthBody.castShadow = true;
        plinthBody.receiveShadow = true;
        gatePedestal.add(plinthBody);

        const collar = new THREE.Mesh(
          new THREE.CylinderGeometry(0.442, 0.432, 0.022, 64),
          new THREE.MeshPhysicalMaterial({
            color: '#c8cfd8',
            metalness: 0.94,
            roughness: 0.22,
            envMapIntensity: 1.65,
          })
        );
        collar.position.y = -0.013;
        collar.scale.set(1.06, 1.0, 1.14);
        gatePedestal.add(collar);
        scene.add(gatePedestal);

        // 2. Smart card face (smooth alpha blending, zero 1-bit jaggies)
        const cardPBR = createCardPBR({
          chipBox: MOUNT_CFG.card.chipBox,
          cardSize: MOUNT_CFG.card.size,
          cornerRadius: MOUNT_CFG.card.cornerRadius,
          showPaintedDigits: true,
        });
        trackTex(cardPBR.map);
        trackTex(cardPBR.bumpMap);
        trackTex(cardPBR.roughnessMap);
        const cardFace = new THREE.Mesh(
          new THREE.PlaneGeometry(MOUNT_CFG.card.size.w, MOUNT_CFG.card.size.h),
          new THREE.MeshPhysicalMaterial({
            map: cardPBR.map,
            bumpMap: cardPBR.bumpMap,
            bumpScale: 0.0025,
            roughnessMap: cardPBR.roughnessMap,
            alphaTest: 0,
            transparent: true,
            depthWrite: false,
            polygonOffset: true,
            polygonOffsetFactor: -1,
            polygonOffsetUnits: -1,
            clearcoat: 0.72,
            clearcoatRoughness: 0.16,
            roughness: 0.28,
            metalness: 0.06,
            envMapIntensity: 1.05,
          })
        );
        cardFace.rotation.x = -Math.PI / 2;
        cardFace.position.y = MOUNT_CFG.card.topY;
        card.add(cardFace);
        card.position.set(0.18, 0.72, 0.12);
        scene.add(card);

        // 3. MRT Ratangga
        mrt.position.set(-18, MOUNT_CFG.mrt.viaductY - MOUNT_CFG.mrt.wheelBottomY, MOUNT_CFG.mrt.railZ);
        const mrtLed = createLedMatrixPBR({
          lineNum: 'M',
          dest: 'BUNDARAN HI',
          arrow: '→',
          label: '',
          theme: 'blue',
          width: 2560,
          height: 265,
        });
        const lf = MOUNT_CFG.mrt.ledFront;
        const ledPivot = new THREE.Group();
        ledPivot.position.set(lf.pos[0], lf.pos[1], lf.pos[2]);
        ledPivot.rotation.z = lf.rakeZ;
        const ledMesh = new THREE.Mesh(
          new THREE.PlaneGeometry(lf.w, lf.h),
          new THREE.MeshStandardMaterial({
            map: trackTex(mrtLed.map),
            emissive: new THREE.Color('#ffffff'),
            emissiveMap: trackTex(mrtLed.emissiveMap),
            emissiveIntensity: 1.45,
            roughness: 0.2,
            metalness: 0.06,
            polygonOffset: true,
            polygonOffsetFactor: -1,
            polygonOffsetUnits: -1,
          })
        );
        ledMesh.rotation.y = Math.PI / 2;
        ledPivot.add(ledMesh);
        mrt.add(ledPivot);
        attachLensHalos(mrt, mrtMeta.headlampMeshes, '#fff2cf', 0.65, 0.24);
        attachLensHalos(mrt, mrtMeta.taillampMeshes, '#ff2a36', 0.45, 0.22);
        scene.add(mrt);
        wheelSpinners.mrt = buildWheelSpinners(mrt, { modelTag: 'mrt' });

        // 4. TransJakarta BRT
        const tjLedFront = createLedMatrixPBR({
          lineNum: '1',
          dest: 'BUNDARAN HI',
          arrow: '→',
          label: 'TUJUAN / TO',
          theme: 'amber',
          width: 2560,
          height: 440,
        });
        const tjLedSide = createLedMatrixPBR({
          lineNum: '1',
          dest: 'BUNDARAN HI',
          arrow: '→',
          label: 'TUJUAN / TO',
          theme: 'amber',
          width: 2560,
          height: 380,
        });
        addLedDecal(tj, MOUNT_CFG.tj.ledFront, tjLedFront, 1.6);
        addLedDecal(tj, MOUNT_CFG.tj.ledSideR, tjLedSide, 1.55);
        addLedDecal(tj, MOUNT_CFG.tj.ledSideL, tjLedSide, 1.55);
        addPlateDecal(tj, MOUNT_CFG.tj.plateFront, 'B 7419 TJ', '08 · 29');
        addPlateDecal(tj, MOUNT_CFG.tj.plateRear, 'B 7419 TJ', '08 · 29');
        attachLensHalos(tj, tjMeta.headlampMeshes, '#fff4d6', 0.72, 0.28);
        attachLensHalos(tj, tjMeta.taillampMeshes, '#ff2432', 0.52, 0.24);
        tj.position.set(-2.2, 0, MOUNT_CFG.tj.laneZ);
        [[-2.75, -1.04], [-2.75, 1.04], [3.3, -1.095], [3.3, 1.095]].forEach(([wx, wz]) => {
          const wao = createContactShadow(contactShadowTex, 1.55, 0.72, 0.62);
          wao.position.set(wx, 0.003, wz);
          tj.add(wao);
        });
        scene.add(tj);
        wheelSpinners.tj = buildWheelSpinners(tj, { modelTag: 'tj' });

        // 5. Mikrotrans JakLingko
        const liveryParams = {
          panelW: MOUNT_CFG.mikro.panelW,
          panelH: MOUNT_CFG.mikro.panelH,
          panelYMin: MOUNT_CFG.mikro.panelYMin,
          xMin: MOUNT_CFG.mikro.xMin,
          splitTopX: MOUNT_CFG.mikro.splitTopX,
          splitBotX: MOUNT_CFG.mikro.splitBotX,
          creaseY: MOUNT_CFG.mikro.creaseY,
          doorSeamX: MOUNT_CFG.mikro.doorSeamX,
          wheels: MOUNT_CFG.mikro.wheels,
          fuelCap: { x: -0.04, y: 0.65, r: 0.064 },
        };
        const mikroR = createMikrotransLiveryPBR({
          ...liveryParams,
          mirror: false,
          showFuelCap: false,
          showDoorHandle: false,
        });
        const mikroL = createMikrotransLiveryPBR({
          ...liveryParams,
          mirror: true,
          showFuelCap: false,
          showDoorHandle: false,
        });
        const makeMikroMat = (bundle: typeof mikroR) => {
          trackTex(bundle.map);
          trackTex(bundle.bumpMap);
          trackTex(bundle.roughnessMap);
          return new THREE.MeshPhysicalMaterial({
            map: bundle.map,
            bumpMap: bundle.bumpMap,
            bumpScale: 0.004,
            roughnessMap: bundle.roughnessMap,
            alphaTest: 0,
            transparent: true,
            depthWrite: false,
            polygonOffset: true,
            polygonOffsetFactor: -1,
            polygonOffsetUnits: -1,
            clearcoat: 1.0,
            clearcoatRoughness: 0.06,
            roughness: 0.24,
            metalness: 0.05,
            envMapIntensity: 1.32,
          });
        };
        const mikroDecalR = new THREE.Mesh(
          new THREE.PlaneGeometry(MOUNT_CFG.mikro.panelW, MOUNT_CFG.mikro.panelH),
          makeMikroMat(mikroR)
        );
        mikroDecalR.position.set(
          MOUNT_CFG.mikro.xMin + MOUNT_CFG.mikro.panelW * 0.5,
          MOUNT_CFG.mikro.panelYCenter,
          MOUNT_CFG.mikro.panelZ
        );
        mikro.add(mikroDecalR);

        const mikroDecalL = new THREE.Mesh(
          new THREE.PlaneGeometry(MOUNT_CFG.mikro.panelW, MOUNT_CFG.mikro.panelH),
          makeMikroMat(mikroL)
        );
        mikroDecalL.position.set(
          MOUNT_CFG.mikro.xMin + MOUNT_CFG.mikro.panelW * 0.5,
          MOUNT_CFG.mikro.panelYCenter,
          -MOUNT_CFG.mikro.panelZ
        );
        mikroDecalL.rotation.y = Math.PI;
        mikro.add(mikroDecalL);

        addPlateDecal(mikro, MOUNT_CFG.mikro.plateFront, 'B 2048 TJ', '05 · 28');
        addPlateDecal(mikro, MOUNT_CFG.mikro.plateRear, 'B 2048 TJ', '05 · 28');
        attachLensHalos(mikro, mikroMeta.headlampMeshes, '#fff5dc', 0.42, 0.24);
        attachLensHalos(mikro, mikroMeta.taillampMeshes, '#ff2634', 0.34, 0.22);
        mikro.position.set(17.6, 0, MOUNT_CFG.mikro.laneZ);
        [[-0.94, -0.715], [-0.94, 0.715], [1.16, -0.715], [1.16, 0.715]].forEach(([wx, wz]) => {
          const wao = createContactShadow(contactShadowTex, 0.92, 0.5, 0.66);
          wao.position.set(wx, 0.003, wz);
          mikro.add(wao);
        });
        scene.add(mikro);
        wheelSpinners.mikro = buildWheelSpinners(mikro, { modelTag: 'mikro' });

        setReady(true);
        applyScene(0, performance.now());
        rafId = window.requestAnimationFrame(tick);
      })
      .catch((err) => {
        console.error('[DipJKT 3D] failed to initialize scene:', err);
        if (!disposed) setLoadError(true);
      });

    return () => {
      disposed = true;
      window.cancelAnimationFrame(rafId);
      ro.disconnect();
      driver.removeEventListener('scroll', onScroll);
      scene.traverse((obj) => {
        if ((obj as THREE.Mesh).isMesh) {
          const mesh = obj as THREE.Mesh;
          mesh.geometry?.dispose();
          const mat = mesh.material;
          if (Array.isArray(mat)) mat.forEach((m) => m.dispose());
          else mat?.dispose();
        }
      });
      ownedTextures.forEach((tex) => tex.dispose());
      [
        brushedSteelPBR.map,
        brushedSteelPBR.bumpMap,
        brushedSteelPBR.roughnessMap,
        brushedGoldPBR.map,
        brushedGoldPBR.bumpMap,
        brushedGoldPBR.roughnessMap,
        anodizedDarkPBR.map,
        anodizedDarkPBR.bumpMap,
        anodizedDarkPBR.roughnessMap,
        tireTreadPBR.bumpMap,
        tireTreadPBR.roughnessMap,
        concretePBR.map,
        concretePBR.bumpMap,
        concretePBR.roughnessMap,
        contactShadowTex,
      ].forEach((tex) => tex?.dispose());
      matUpgrader.dispose();
      studioEnv.dispose();
      renderer.dispose();
    };
  }, []);

  const jumpToBeat = (idx: number) => {
    const driver = driverRef.current;
    if (!driver) return;
    const max = driver.scrollHeight - driver.clientHeight;
    driver.scrollTo({ top: max * (BEAT_ANCHORS[idx] ?? 0), behavior: 'smooth' });
  };

  return (
    <div
      ref={driverRef}
      className="no-scrollbar relative min-h-0 flex-1 touch-pan-y overflow-x-hidden overflow-y-auto overscroll-contain bg-[#f2f0eb]"
    >
      <div ref={trackRef} className="relative" style={{ height: '2800px' }}>
        <div
          ref={stickyRef}
          className="sticky top-0 flex flex-col bg-[#f2f0eb]"
          style={{ height: '580px' }}
        >
          {/* Open seamless 3D stage (same #f2f0eb surface as text below) */}
          <div ref={stageRef} className="relative min-h-[220px] flex-1 overflow-hidden bg-[#f2f0eb]">
            <canvas ref={canvasRef} className="block h-full w-full" />

            {/* Soft bottom safety feather */}
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-x-0 bottom-0 z-[2] h-8"
              style={{
                background: 'linear-gradient(180deg, rgba(242,240,235,0) 0%, #f2f0eb 100%)',
              }}
            />

            {!ready && !loadError && (
              <div className="absolute inset-0 z-20 flex items-center justify-center bg-[#f2f0eb] px-6 text-center text-[13px] font-bold text-muted">
                {t('tutorial.loading3d')}
              </div>
            )}

            {loadError && (
              <div className="absolute inset-0 z-20 flex items-center justify-center bg-[#f2f0eb] px-6 text-center text-[13px] font-semibold text-muted">
                {t('tutorial.loadError3d')}
              </div>
            )}

            {activeBeat && ready && (
              <div
                className={`pointer-events-none absolute bottom-3.5 left-1/2 z-[6] -translate-x-1/2 whitespace-nowrap rounded-full px-3 py-1 font-mono-code text-[11px] font-bold text-[#f8f6f2] shadow-md transition-opacity duration-250 ${
                  activeBeat.chipTone === 'emerald'
                    ? 'bg-[#0f7648]'
                    : activeBeat.chipTone === 'blue'
                      ? 'bg-[#0b63b6]'
                      : 'bg-[#141a22]/92'
                } ${chipShown ? 'opacity-100' : 'opacity-0'}`}
              >
                {activeBeat.chip}
              </div>
            )}

            {ready && (
              <div
                className={`pointer-events-none absolute bottom-4 left-1/2 z-[12] inline-flex -translate-x-1/2 items-center gap-1.5 rounded-full bg-[#141a22] px-3.5 py-1.5 text-[12px] font-extrabold text-[#fcfbf9] shadow-lg transition-opacity duration-250 ${
                  cueHidden ? 'opacity-0' : 'animate-bounce opacity-100'
                }`}
              >
                <span>{t('tutorial.scrollCue')}</span>
                <span aria-hidden="true">↓</span>
              </div>
            )}
          </div>

          {/* Seamless story copy block — exact #f2f0eb, zero border-top cutoff */}
          <div className="flex flex-[0_0_auto] flex-col justify-start bg-transparent px-6 pb-4 pt-3 sm:px-9">
            {activeBeat && (
              <>
                <div className="font-mono-code text-[11px] font-extrabold uppercase tracking-[0.08em] text-[#0b63b6]">
                  {activeBeat.kicker}
                </div>
                <h3 className="mt-1 min-h-[28px] text-[22px] font-extrabold leading-[1.18] tracking-[-0.03em] text-[#141a22]">
                  {typedTitle}
                  {cursorStage === 'title' && (
                    <span className="ml-0.5 inline-block h-[1.05em] w-[2px] animate-pulse bg-[#141a22] align-[-0.15em]" />
                  )}
                </h3>
                <p className="mt-2 min-h-[72px] max-w-[60ch] text-[14px] leading-[1.56] text-[#2f3744]">
                  {typedBody}
                  {cursorStage === 'body' && (
                    <span className="ml-0.5 inline-block h-[1.05em] w-[2px] animate-pulse bg-[#141a22] align-[-0.15em]" />
                  )}
                </p>
              </>
            )}

            <div className="mt-auto flex items-center justify-between pt-2.5 text-[11.5px] font-bold text-[#525965]">
              <div className="flex items-center gap-1.5">
                {beats.map((_, i) => (
                  <button
                    key={i}
                    type="button"
                    aria-label={t('tutorial.slideAria', { num: i + 1 })}
                    onClick={() => jumpToBeat(i)}
                    className={`h-1.5 rounded-full border-0 p-0 transition-all duration-200 ${
                      i === beatIdx ? 'w-5 bg-[#141a22]' : 'w-1.5 bg-[#ccc8bf]'
                    }`}
                  />
                ))}
              </div>
              <span className="tabular-nums font-mono-code">
                {String(beatIdx + 1).padStart(2, '0')} / {String(beats.length || 5).padStart(2, '0')}
              </span>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
