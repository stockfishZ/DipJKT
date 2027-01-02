import type * as THREE from 'three';

export function createStudioEnvironment(renderer: THREE.WebGLRenderer): {
  envMap: THREE.Texture;
  dispose(): void;
};

export interface UpgradedObjectMeta {
  glassMeshes: THREE.Mesh[];
  headlampMeshes: THREE.Mesh[];
  taillampMeshes: THREE.Mesh[];
  emeraldMeshes: THREE.Mesh[];
}

export function createMaterialUpgrader(textures: {
  brushedSteel?: Record<string, unknown>;
  brushedGold?: Record<string, unknown>;
  anodizedDark?: Record<string, unknown>;
  tireTread?: Record<string, unknown>;
}): {
  upgradeObject(root: THREE.Object3D, modelTag: string): UpgradedObjectMeta;
  dispose(): void;
};

export function createGlowSprite(
  colorHex?: string,
  size?: number,
  opacity?: number
): THREE.Sprite;

export function createContactShadow(
  texture: THREE.Texture | null | undefined,
  width: number,
  depth: number,
  opacity?: number
): THREE.Mesh;

export function buildWheelSpinners(
  root: THREE.Object3D,
  opts?: { modelTag?: string }
): Array<{
  pivot: THREE.Group;
  radius: number;
}>;
