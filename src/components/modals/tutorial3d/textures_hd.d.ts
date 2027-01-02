import type * as THREE from 'three';

export function setMaxAnisotropy(n: number): void;

export function createCardPBR(opts?: {
  chipBox?: { xMin: number; xMax: number; zMin: number; zMax: number };
  cardSize?: { w: number; h: number };
  cornerRadius?: number;
  showPaintedDigits?: boolean;
  width?: number;
  height?: number;
}): {
  map: THREE.CanvasTexture;
  bumpMap: THREE.CanvasTexture;
  roughnessMap: THREE.CanvasTexture;
  alphaTest: number;
};

export function createReaderPadPBR(opts?: {
  width?: number;
  height?: number;
}): {
  map: THREE.CanvasTexture;
  bumpMap: THREE.CanvasTexture;
  roughnessMap: THREE.CanvasTexture;
  emissiveMap: THREE.CanvasTexture;
};

export function createMikrotransLiveryPBR(opts?: {
  mirror?: boolean;
  panelW?: number;
  panelH?: number;
  panelYMin?: number;
  xMin?: number;
  splitTopX?: number;
  splitBotX?: number;
  wheels?: Array<{ x: number; y: number; r: number }>;
  doorSeamX?: number;
  showFuelCap?: boolean;
  showDoorHandle?: boolean;
  fuelCap?: { x: number; y: number; r: number };
  rearBumperWrap?: boolean;
  creaseY?: number;
  width?: number;
  height?: number;
}): {
  map: THREE.CanvasTexture;
  bumpMap: THREE.CanvasTexture;
  roughnessMap: THREE.CanvasTexture;
};

export function createLedMatrixPBR(opts?: {
  lineNum?: string;
  dest?: string;
  arrow?: string;
  label?: string;
  theme?: 'amber' | 'blue' | 'white';
  width?: number;
  height?: number;
}): {
  map: THREE.CanvasTexture;
  emissiveMap: THREE.CanvasTexture;
};

export function createBrushedMetalPBR(opts?: {
  baseHex?: string;
  direction?: string;
  scale?: number;
  size?: number;
}): {
  map: THREE.CanvasTexture;
  bumpMap: THREE.CanvasTexture;
  roughnessMap: THREE.CanvasTexture;
};

export function createTireTreadPBR(opts?: {
  size?: number;
  repeatX?: number;
  repeatY?: number;
}): {
  bumpMap: THREE.CanvasTexture;
  roughnessMap: THREE.CanvasTexture;
};

export function createConcretePBR(opts?: {
  size?: number;
  repeatX?: number;
  repeatY?: number;
}): {
  map: THREE.CanvasTexture;
  bumpMap: THREE.CanvasTexture;
  roughnessMap: THREE.CanvasTexture;
};

export function createPlateTexture(
  plateText?: string,
  subText?: string,
  opts?: {
    bg?: string;
    fg?: string;
    width?: number;
    height?: number;
  }
): THREE.CanvasTexture;

export function createContactShadowTexture(opts?: {
  size?: number;
  color?: number[];
  peakAlpha?: number;
  falloff?: number;
}): THREE.CanvasTexture;
