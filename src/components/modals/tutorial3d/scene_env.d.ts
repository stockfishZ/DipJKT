import type * as THREE from 'three';

export function createStudioEnvironment(renderer: THREE.WebGLRenderer): {
  envMap: THREE.Texture;
  dispose(): void;
};

export function createMaterialUpgrader(textures: {
  brushedSteel?: Record<string, unknown>;
  brushedGold?: Record<string, unknown>;
  anodizedDark?: Record<string, unknown>;
  tireTread?: Record<string, unknown>;
}): (
  root: THREE.Object3D,
  opts?: { modelName?: string }
) => {
  headlampMeshes: THREE.Mesh[];
  taillampMeshes: THREE.Mesh[];
  ledScreenMeshes: THREE.Mesh[];
  glassMeshes: THREE.Mesh[];
  tireMeshes: THREE.Mesh[];
  rimMeshes: THREE.Mesh[];
  wheelMeshes: THREE.Mesh[];
  upgradedCount: number;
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
  center: THREE.Vector3;
  modelTag: string;
}>;
