// @ts-expect-error -- zero-dependency pure ESM core shared directly with Node backend
import * as core from './compositing-core.mjs';

export type LayerBlendMode =
  | 'normal'
  | 'screen'
  | 'multiply'
  | 'overlay'
  | 'add'
  | 'difference';

export type LayerMaskShape =
  | 'rect'
  | 'ellipse'
  | 'polygon'
  | 'bezier'
  | 'linear_wipe'
  | 'radial_wipe';

export type LayerMaskMode = 'add' | 'subtract' | 'intersect';

export type CompositingEasing = 'linear' | 'ease' | 'in' | 'out' | 'inout' | 'bezier';

export type CompositingPresetName =
  | 'reveal-diagonal'
  | 'pip'
  | 'split-2up'
  | 'split-3up';

export interface LayerVec2 {
  x: number;
  y: number;
}

export interface LayerCrop {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

export interface LayerTransform {
  position: LayerVec2;
  scale: LayerVec2;
  rotation: number;
  anchor: LayerVec2;
  crop: LayerCrop;
  opacity: number;
  blendMode: LayerBlendMode;
}

export interface LayerMaskPoint {
  x: number;
  y: number;
  inX?: number;
  inY?: number;
  outX?: number;
  outY?: number;
}

export interface LayerMask {
  id: string;
  shape: LayerMaskShape;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  rotation?: number;
  points?: LayerMaskPoint[];
  angle?: number;
  progress?: number;
  centerX?: number;
  centerY?: number;
  startAngle?: number;
  feather: number;
  invert: boolean;
  expansion: number;
  mode: LayerMaskMode;
}

export interface CompositingKeyframe {
  id: string;
  property: string;
  timeSec: number;
  value: number;
  easing: CompositingEasing;
  bezier?: [number, number, number, number];
  beatRef?: string;
}

export interface EvaluatedClipCompositing {
  transform: LayerTransform;
  masks: LayerMask[];
}

export interface CompositingClipLike {
  transform?: Record<string, unknown> | null;
  blendMode?: string;
  masks?: Array<Partial<LayerMask>> | null;
  compositingKeyframes?: CompositingKeyframe[] | null;
}

export interface BeatGridLike {
  bpm?: number;
  fps?: number;
  offsetSec?: number;
  offset?: number;
  beatsPerBar?: number;
  beats?: Array<number | { frame?: number; timeSec?: number; strength?: number; label?: string }>;
}

export interface PresetClipSpec {
  transform: LayerTransform | null;
  masks: LayerMask[];
  compositingKeyframes: CompositingKeyframe[];
}

export interface ExpandedCompositingPreset {
  preset: CompositingPresetName;
  direction?: 'lr' | 'tb';
  clips: PresetClipSpec[];
  transform?: LayerTransform | null;
  masks?: LayerMask[];
  compositingKeyframes?: CompositingKeyframe[];
}

export interface ExpandCompositingPresetOptions {
  angle?: number;
  feather?: number;
  startSec?: number;
  endSec?: number;
  start?: string | number;
  end?: string | number;
  beats?: number;
  beatGrid?: BeatGridLike | null;
  clipStartSec?: number;
  clipDurationSec?: number;
  fps?: number;
  easing?: CompositingEasing;
  maskId?: string;
  corner?: 'tl' | 'tr' | 'bl' | 'br';
  scale?: number;
  inset?: number;
  withRectMask?: boolean;
  direction?: 'lr' | 'tb';
}

export const LAYER_BLEND_MODES: readonly LayerBlendMode[] = core.LAYER_BLEND_MODES;
export const LAYER_MASK_SHAPES: readonly LayerMaskShape[] = core.LAYER_MASK_SHAPES;
export const LAYER_MASK_MODES: readonly LayerMaskMode[] = core.LAYER_MASK_MODES;
export const COMPOSITING_EASING_MODES: readonly CompositingEasing[] = core.COMPOSITING_EASING_MODES;
export const COMPOSITING_PRESET_NAMES: readonly CompositingPresetName[] = core.COMPOSITING_PRESET_NAMES;
export const ANIMATABLE_TRANSFORM_PROPERTIES: readonly string[] = core.ANIMATABLE_TRANSFORM_PROPERTIES;
export const ANIMATABLE_MASK_SUBPROPERTIES: readonly string[] = core.ANIMATABLE_MASK_SUBPROPERTIES;
export const DEFAULT_LAYER_TRANSFORM: Readonly<LayerTransform> = core.DEFAULT_LAYER_TRANSFORM;

export function createDefaultLayerTransform(): LayerTransform {
  return core.createDefaultLayerTransform();
}

export function isValidCompositingProperty(property: string): boolean {
  return core.isValidCompositingProperty(property);
}

export function parseMaskPropertyPath(property: string): { index: number; field: string } | null {
  return core.parseMaskPropertyPath(property);
}

export function normalizeLayerTransform(
  rawTransform: Record<string, unknown> | null | undefined,
  clip?: CompositingClipLike | null,
  options?: { canvasWidth?: number; canvasHeight?: number },
): LayerTransform {
  return core.normalizeLayerTransform(rawTransform, clip, options);
}

export function isDefaultLayerTransform(transform: Partial<LayerTransform> | null | undefined): boolean {
  return core.isDefaultLayerTransform(transform);
}

export function normalizeLayerMask(rawMask: Partial<LayerMask> | null | undefined, fallbackIdx = 0): LayerMask {
  return core.normalizeLayerMask(rawMask, fallbackIdx);
}

export function hasClipGeneralizedCompositing(
  clip: CompositingClipLike | null | undefined,
  options?: { canvasWidth?: number; canvasHeight?: number },
): boolean {
  return core.hasClipGeneralizedCompositing(clip, options);
}

export function projectUsesGeneralizedCompositing(project: {
  metadata?: { canvas?: { width?: number; height?: number } };
  timeline?: {
    tracks?: Array<{ id: string; kind: string; visible?: boolean }>;
    clips?: Array<CompositingClipLike & { trackId: string }>;
  };
}): boolean {
  return core.projectUsesGeneralizedCompositing(project);
}

export function evaluateCubicBezier(t: number, x1: number, y1: number, x2: number, y2: number): number {
  return core.evaluateCubicBezier(t, x1, y1, x2, y2);
}

export function evaluateEasing(
  t: number,
  easing: CompositingEasing | string = 'linear',
  bezier?: [number, number, number, number] | null,
): number {
  return core.evaluateEasing(t, easing, bezier);
}

export function parseEasingSpec(spec: string): {
  easing: CompositingEasing;
  bezier?: [number, number, number, number];
} {
  return core.parseEasingSpec(spec);
}

export function getBeatDurationSec(beatGrid?: BeatGridLike | null, fallbackBpm = 120): number {
  return core.getBeatDurationSec(beatGrid, fallbackBpm);
}

export function resolveBeatTimeSec(
  spec: string | number,
  beatGrid?: BeatGridLike | null,
  clipStartSec = 0,
  fps = 30,
): number {
  return core.resolveBeatTimeSec(spec, beatGrid, clipStartSec, fps);
}

export function interpolateCompositingTrack(
  keyframes: CompositingKeyframe[],
  localTimeSec: number,
  fallbackValue: number,
): number {
  return core.interpolateCompositingTrack(keyframes, localTimeSec, fallbackValue);
}

export function evaluateClipCompositingAt(
  clip: CompositingClipLike | null | undefined,
  localTimeSec = 0,
  options?: { canvasWidth?: number; canvasHeight?: number },
): EvaluatedClipCompositing {
  return core.evaluateClipCompositingAt(clip, localTimeSec, options);
}

export function rasterizeMasksAlpha(
  masks: Array<Partial<LayerMask>> | null | undefined,
  width: number,
  height: number,
  options?: { opacityMultiplier?: number },
): Uint8Array {
  return core.rasterizeMasksAlpha(masks, width, height, options);
}

export function expandCompositingPreset(
  presetName: CompositingPresetName | string,
  options?: ExpandCompositingPresetOptions,
): ExpandedCompositingPreset {
  return core.expandCompositingPreset(presetName, options);
}
