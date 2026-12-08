import * as THREE from 'three';

/** Uniform objects shared by reference across every hologram-family material. */
export const shared = {
  uTime: { value: 0 },
  /** scan-in reveal: fragments above this world Y are discarded */
  uClipY: { value: 1e5 },
  /** model section (layer scrub on a model) */
  uSectionY: { value: 1e5 },
  /** 0..1 strength of the bright scan edge */
  uScanEdge: { value: 0 },
  /** 0..1 glitch pulse */
  uGlitch: { value: 0 },
  /** world-Y range of the current content (for the sweeping band) */
  uMinY: { value: 0 },
  uMaxY: { value: 1 },
  /** global hologram gain (boosted when bloom is off) */
  uGain: { value: 1 },
  /** 1 = support structures drawn (green), 0 = hidden */
  uSupports: { value: 1 },
};

/** Same reveal/section heights as clipping planes for the built-in (solid) materials. */
export const revealPlane = new THREE.Plane(new THREE.Vector3(0, -1, 0), 1e5);
export const sectionPlane = new THREE.Plane(new THREE.Vector3(0, -1, 0), 1e5);

export function setReveal(y: number): void {
  shared.uClipY.value = y;
  revealPlane.constant = y;
}

export function setSection(y: number): void {
  shared.uSectionY.value = y;
  sectionPlane.constant = y;
}

/** Hologram tints, one per part (cyan/blue family with a few teal/violet accents). */
export const HOLO_TINTS = [
  '#3fd6ff', '#4f8dff', '#36f0cf', '#8bb6ff', '#71e4ff', '#9a8cff', '#2fb5ff', '#5fffd0', '#b2e8ff', '#5fc4ff',
  '#46a2ff', '#7cf6e8',
];

export const ACCENT = new THREE.Color('#ffb347');
export const HOLO = new THREE.Color('#46d9ff');
