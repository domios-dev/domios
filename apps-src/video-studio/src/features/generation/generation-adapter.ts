import { API_ROUTES, type LintIssue } from '../../shared/api-contract';
import type {
  CameraPathPoint,
  ClipRef,
  EngineAdapterManifest,
  EngineParameter,
  FrameIndexing,
  GateConfig,
  Generation,
  MediaAsset,
  ProjectState,
  RenderNodeConfig,
  ShotCard,
  TimelineClip,
} from '../../shared/schema';

// ============================================================================
// Generalized Engine Adapter Types (compatible with server & extended manifests)
// ============================================================================

export interface GenerationPromptBlockDef {
  id: string;
  label?: string;
  name?: string;
  role?: string;
  required?: boolean;
  multiline?: boolean;
}

export interface GenerationInputSlotDef {
  id: string;
  name?: string;
  label?: string;
  kind: string;
  role?: string;
  cardinality?: 'single' | 'multiple';
  required?: boolean;
  multiple?: boolean;
  accept?: string[];
  description?: string;
}

export interface GenerationParamOptionObj {
  value: string;
  label?: string;
}

export interface GenerationParamDef {
  id?: string;
  label?: string;
  type: 'integer' | 'number' | 'string' | 'boolean' | 'enum';
  default?: unknown;
  min?: number;
  max?: number;
  step?: number;
  unit?: string;
  options?: Array<string | GenerationParamOptionObj>;
  description?: string;
}

export interface GenerationRecipeDef {
  id: string;
  name: string;
  description?: string;
  params?: Record<string, unknown>;
  inputDefaults?: Record<string, unknown>;
}

export interface GenerationCapabilitiesDef {
  progress?: boolean;
  eta?: boolean;
  thumbnail?: boolean;
  liveThumbnail?: boolean;
  cancel?: boolean;
  [key: string]: boolean | undefined;
}

export interface GenerationEngineManifest {
  id: string;
  name: string;
  version: string;
  description?: string;
  inputs?: GenerationInputSlotDef[];
  promptBlocks?: GenerationPromptBlockDef[];
  parameters?: Array<EngineParameter | GenerationParamDef>;
  params?: Record<string, GenerationParamDef>;
  capabilities?: GenerationCapabilitiesDef;
  recipes?: GenerationRecipeDef[];
  outputs?:
    | { kind: string; mimeTypes?: string[]; filenamePattern?: string }
    | Array<{ id?: string; kind: string; mimeTypes?: string[]; format?: string }>;
  transport?: { kind?: string; type?: string; [key: string]: unknown };
}

export interface ResolvedAdapterCapabilities {
  progress: boolean;
  eta: boolean;
  liveThumbnail: boolean;
  cancel: boolean;
}

export interface ResolvedNodeInfo {
  nodeId: string | null;
  nodeName: string | null;
  gpuLabel: string | null;
  status: RenderNodeConfig['status'] | null;
}

export interface GenerationBoxDisplay {
  clipId: string;
  generationId: string;
  status: Generation['status'];
  isActive: boolean;
  isPending: boolean;
  isRunning: boolean;
  isFailed: boolean;
  isWaitingForNode: boolean;
  line1: string;
  statusWord: string;
  statusTone: 'muted' | 'accent' | 'warn' | 'err' | 'ok';
  breathing: boolean;
  line3: string;
  engineLabel: string;
  nodeName: string | null;
  gpuLabel: string | null;
  etaLabel: string | null;
  showProgressBar: boolean;
  progressPct: number | null;
  capabilities: ResolvedAdapterCapabilities;
  canShowLiveThumb: boolean;
  canCancel: boolean;
  previewCenteredLabel: string;
  staleVersionWarning: string | null;
}

export interface ResolvedPromptBlock {
  id: string;
  label: string;
  role: string;
  text: string;
}

export interface ResolvedGenerationParam {
  id: string;
  label: string;
  type: 'integer' | 'number' | 'string' | 'boolean' | 'enum';
  value: unknown;
  formattedValue: string;
  unit?: string;
  defaultValue?: unknown;
  recipeDefaultValue?: unknown;
  changed: boolean;
}

export interface ResolvedClipRefItem {
  ref: ClipRef;
  roleLabel: string;
  displayName: string;
  isPinnedOriginal: boolean;
  kind: 'image' | 'video' | 'camera' | 'audio' | 'other';
  thumbUrl: string | null;
  previewUrl: string | null;
  sourceFrameMapping: string | null;
  offByOneWarning: string | null;
  cameraSummary: string | null;
  cameraPoints: CameraPathPoint[];
  isRangeOnly: boolean;
  rangeTIn?: number;
  rangeTOut?: number;
}

export interface GenerationQueueItem {
  clipId: string;
  clipName: string;
  trackId: string;
  startSec: number;
  endSec: number;
  queuePosition: number | null;
  generation: Generation;
  display: GenerationBoxDisplay;
  recipeName: string | null;
  staleVersionWarning: string | null;
}

export interface GenerationQueueNodeGroup {
  groupKey: string;
  nodeId: string | null;
  nodeName: string;
  gpuLabel: string | null;
  nodeStatus: RenderNodeConfig['status'] | null;
  items: GenerationQueueItem[];
}

export interface ResolvedShotGateVerdict {
  key: string;
  name: string;
  stage?: string;
  verdict: string;
  tone: 'ok' | 'warn' | 'err' | 'muted';
}

export interface ResolvedShotCardDisplay {
  barSecondLine: string | null;
  stage: string | null;
  taskKey: string | null;
  verdict: string | null;
  verdictTone: 'ok' | 'warn' | 'err' | 'muted';
  summary: string | null;
  ownerAgent: string | null;
  version: string | null;
  notes: string | null;
  gates: ResolvedShotGateVerdict[];
}

// ============================================================================
// Constants
// ============================================================================

const BASE_REF_ROLE_LABELS: Record<string, string> = {
  original_reference: 'Original reference',
  start_frame: 'Start frame',
  end_frame: 'End frame',
  keyframe: 'Keyframe',
  style: 'Style',
  character: 'Character',
  video: 'Video',
  structure_pass: 'Video',
  structure_video: 'Video',
  camera: 'Camera path',
  camera_path: 'Camera path',
  depth: 'Depth',
  normals: 'Normals',
  mask: 'Mask',
  audio: 'Audio',
  other: 'Reference',
};

const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|bmp|avif|svg)$/i;
const VIDEO_EXT_RE = /\.(mp4|webm|mov|m4v|mkv)$/i;
const AUDIO_EXT_RE = /\.(wav|mp3|ogg|flac|m4a|aac)$/i;
const CAMERA_EXT_RE = /(\.camera\.json|camera[_-]?path\.json|\.cam\.json)$/i;

const INTERNAL_RECIPE_KEYS = new Set([
  'prompts',
  'promptBlocks',
  'prompt_blocks',
  'negativePrompt',
  'negative_prompt',
  'prompt',
]);

// ============================================================================
// Capability & Engine Lookup Helpers
// ============================================================================

export function resolveAdapterCapabilities(
  adapter?: GenerationEngineManifest | EngineAdapterManifest | null,
): ResolvedAdapterCapabilities {
  if (!adapter || !adapter.capabilities) {
    return {
      progress: true,
      eta: true,
      liveThumbnail: true,
      cancel: true,
    };
  }
  const caps = adapter.capabilities as GenerationCapabilitiesDef;
  const liveThumb =
    caps.liveThumbnail !== undefined
      ? Boolean(caps.liveThumbnail)
      : caps.thumbnail !== undefined
        ? Boolean(caps.thumbnail)
        : true;
  return {
    progress: caps.progress === undefined ? true : Boolean(caps.progress),
    eta: caps.eta === undefined ? true : Boolean(caps.eta),
    liveThumbnail: liveThumb,
    cancel: caps.cancel === undefined ? true : Boolean(caps.cancel),
  };
}

export function findAdapterForGeneration(
  generation: Generation | null | undefined,
  engines: readonly GenerationEngineManifest[],
): GenerationEngineManifest | null {
  if (!generation || engines.length === 0) return null;
  const candidates = [generation.engineId, generation.generator, generation.model]
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .map((v) => v.trim().toLowerCase());
  if (candidates.length === 0) return null;

  for (const key of candidates) {
    const exact = engines.find(
      (e) => e.id.toLowerCase() === key || e.name.toLowerCase() === key,
    );
    if (exact) return exact;
  }
  return null;
}

export function resolveEngineLabel(
  generation: Generation | null | undefined,
  adapter?: GenerationEngineManifest | null,
): string {
  if (adapter?.name) return adapter.name;
  if (generation?.engineId) return generation.engineId;
  if (generation?.model) return generation.model;
  if (generation?.generator) return generation.generator;
  return 'Engine';
}

export function resolveNodeInfo(
  generation: Generation | null | undefined,
  renderNodes: readonly RenderNodeConfig[] = [],
): ResolvedNodeInfo {
  const genNodeId = generation?.nodeId?.trim() || null;
  const genNodeName = (generation?.nodeName || generation?.machine)?.trim() || null;
  const genGpu = (generation?.gpuLabel || generation?.gpu)?.trim() || null;

  const matched =
    (genNodeId ? renderNodes.find((n) => n.id === genNodeId) : undefined) ??
    (genNodeName
      ? renderNodes.find(
          (n) =>
            n.name.toLowerCase() === genNodeName.toLowerCase() ||
            n.id.toLowerCase() === genNodeName.toLowerCase(),
        )
      : undefined) ??
    null;

  return {
    nodeId: matched?.id ?? genNodeId,
    nodeName: matched?.name ?? genNodeName,
    gpuLabel: genGpu || matched?.gpuLabel || null,
    status: matched?.status ?? null,
  };
}

export function formatGenerationEta(eta: Generation['eta']): string | null {
  if (eta === undefined || eta === null) return null;
  if (typeof eta === 'string') {
    const trimmed = eta.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (typeof eta === 'number' && Number.isFinite(eta) && eta > 0) {
    const secs = Math.round(eta);
    if (secs < 60) return `~${secs}s`;
    const mins = Math.floor(secs / 60);
    const rem = secs % 60;
    return rem > 0 ? `~${mins}m ${rem}s` : `~${mins} min`;
  }
  return null;
}

export function resolveStaleVersionWarning(
  generation: Generation | null | undefined,
): string | null {
  if (!generation) return null;
  if (
    typeof generation.version === 'number' &&
    typeof generation.newestPassedVersion === 'number' &&
    generation.version < generation.newestPassedVersion
  ) {
    return `Stale version v${generation.version} (v${generation.newestPassedVersion} passed)`;
  }
  return null;
}

export function isClipGenerationActive(
  clip: Pick<TimelineClip, 'generation'> | null | undefined,
): boolean {
  return Boolean(clip?.generation && clip.generation.status !== 'done');
}

export function isClipGenerationPending(
  clip: Pick<TimelineClip, 'generation'> | null | undefined,
): boolean {
  const st = clip?.generation?.status;
  return st === 'queued' || st === 'running' || st === 'waiting_for_node';
}

export function countPendingGenerationBoxes(
  clips: readonly TimelineClip[] | null | undefined,
): number {
  if (!clips) return 0;
  let count = 0;
  for (const clip of clips) {
    if (isClipGenerationPending(clip)) count += 1;
  }
  return count;
}

export function resolveGenerationThumbUrl(
  projectSlug: string,
  clip: TimelineClip,
  mediaBin: readonly MediaAsset[] = [],
): string | null {
  const thumbPath = clip.generation?.thumbPath?.trim();
  if (thumbPath) {
    if (
      thumbPath.startsWith('data:') ||
      thumbPath.startsWith('blob:') ||
      thumbPath.startsWith('http://') ||
      thumbPath.startsWith('https://') ||
      thumbPath.startsWith('./') ||
      thumbPath.startsWith('/')
    ) {
      return thumbPath;
    }
    const normalized = thumbPath.replace(/\\/g, '/');
    const matched = mediaBin.find(
      (m) =>
        m.relPath.replace(/\\/g, '/') === normalized ||
        m.thumbRelPath?.replace(/\\/g, '/') === normalized,
    );
    if (matched) {
      return matched.thumbRelPath?.replace(/\\/g, '/') === normalized
        ? API_ROUTES.mediaThumb(projectSlug, matched.id)
        : API_ROUTES.mediaStream(projectSlug, matched.id);
    }
  }
  if (clip.mediaId) {
    const asset = mediaBin.find((m) => m.id === clip.mediaId);
    if (asset?.thumbRelPath) {
      return API_ROUTES.mediaThumb(projectSlug, asset.id);
    }
  }
  return null;
}

// ============================================================================
// Live Generation Box Display Model (Timeline & Preview)
// ============================================================================

export function buildGenerationBoxDisplay(
  clip: TimelineClip,
  engines: readonly GenerationEngineManifest[] = [],
  renderNodes: readonly RenderNodeConfig[] = [],
): GenerationBoxDisplay | null {
  const gen = clip.generation;
  if (!gen) return null;

  const adapter = findAdapterForGeneration(gen, engines);
  const caps = resolveAdapterCapabilities(adapter);
  const engineLabel = resolveEngineLabel(gen, adapter);
  const activeRecipe = resolveActiveRecipe(gen, adapter);
  const recipeLabel = activeRecipe?.name ?? formatRecipeShortName(gen.recipe) ?? null;
  const nodeInfo = resolveNodeInfo(gen, renderNodes);
  const etaLabel = caps.eta ? formatGenerationEta(gen.eta) : null;
  const rawProgress =
    typeof gen.progress === 'number' && Number.isFinite(gen.progress)
      ? Math.max(0, Math.min(100, Math.round(gen.progress)))
      : null;
  const progressPct = caps.progress ? rawProgress : null;

  const isActive = gen.status !== 'done';
  const isPending =
    gen.status === 'queued' ||
    gen.status === 'running' ||
    gen.status === 'waiting_for_node';
  const isRunning = gen.status === 'running';
  const isFailed = gen.status === 'failed';
  const isWaitingForNode = gen.status === 'waiting_for_node';

  const promptExcerpt = gen.prompt
    ? gen.prompt.replace(/\s+/g, ' ').trim().slice(0, 48)
    : null;
  const line1 =
    clip.name?.trim() ||
    clip.createdBy?.name?.trim() ||
    promptExcerpt ||
    engineLabel;

  let statusWord: string;
  let statusTone: GenerationBoxDisplay['statusTone'];
  let breathing = false;

  switch (gen.status) {
    case 'queued': {
      const posLabel =
        typeof gen.queuePosition === 'number' && Number.isFinite(gen.queuePosition)
          ? `#${gen.queuePosition === 0 ? 1 : gen.queuePosition}`
          : null;
      statusWord = ['Queued', posLabel, etaLabel].filter(Boolean).join(' · ');
      statusTone = 'muted';
      break;
    }
    case 'waiting_for_node':
      statusWord = nodeInfo.nodeName
        ? `Waiting for ${nodeInfo.nodeName}`
        : 'Waiting for node';
      statusTone = 'warn';
      break;
    case 'running':
      statusWord =
        caps.progress && progressPct !== null
          ? `Generating ${progressPct}%`
          : 'Generating';
      statusTone = 'accent';
      breathing = true;
      break;
    case 'failed':
      statusWord = 'Failed';
      statusTone = 'err';
      break;
    case 'done':
    default:
      statusWord = 'Ready';
      statusTone = 'ok';
      break;
  }

  const line3 = [
    engineLabel,
    recipeLabel,
    nodeInfo.nodeName,
    nodeInfo.gpuLabel,
    gen.status !== 'queued' ? etaLabel : null,
  ]
    .filter((part): part is string => Boolean(part))
    .join(' · ');

  const showProgressBar =
    caps.progress &&
    progressPct !== null &&
    (isRunning || (gen.status === 'queued' && progressPct > 0));

  const previewCenteredLabel =
    gen.status === 'running'
      ? [
          'Generating',
          caps.progress && progressPct !== null ? `${progressPct}%` : null,
          engineLabel,
        ]
          .filter(Boolean)
          .join(' · ')
      : gen.status === 'waiting_for_node'
        ? [
            nodeInfo.nodeName ? `Waiting for ${nodeInfo.nodeName}` : 'Waiting for node',
            engineLabel,
          ]
            .filter(Boolean)
            .join(' · ')
        : gen.status === 'failed'
          ? ['Failed', engineLabel].filter(Boolean).join(' · ')
          : ['Queued', engineLabel].filter(Boolean).join(' · ');

  return {
    clipId: clip.id,
    generationId: gen.id,
    status: gen.status,
    isActive,
    isPending,
    isRunning,
    isFailed,
    isWaitingForNode,
    line1,
    statusWord,
    statusTone,
    breathing,
    line3,
    engineLabel,
    nodeName: nodeInfo.nodeName,
    gpuLabel: nodeInfo.gpuLabel,
    etaLabel,
    showProgressBar,
    progressPct,
    capabilities: caps,
    canShowLiveThumb: caps.liveThumbnail,
    canCancel: caps.cancel && isPending,
    previewCenteredLabel,
    staleVersionWarning: resolveStaleVersionWarning(gen),
  };
}

// ============================================================================
// Queue Popover Grouping by Configured Render Nodes
// ============================================================================

export function buildGenerationQueueGroups(
  project: ProjectState | null,
  engines: readonly GenerationEngineManifest[] = [],
  renderNodes: readonly RenderNodeConfig[] = [],
): GenerationQueueNodeGroup[] {
  if (!project) return [];

  const queueIds = project.generationQueue ?? [];
  const queueIndexMap = new Map<string, number>();
  queueIds.forEach((id, idx) => queueIndexMap.set(id, idx));

  const items: GenerationQueueItem[] = [];
  for (const clip of project.timeline.clips) {
    const gen = clip.generation;
    if (!gen) continue;
    const inQueue = queueIndexMap.has(clip.id) || queueIndexMap.has(gen.id);
    if (!isClipGenerationPending(clip) && !inQueue) continue;
    if (gen.status === 'done') continue;

    const display = buildGenerationBoxDisplay(clip, engines, renderNodes);
    if (!display) continue;

    const adapter = findAdapterForGeneration(gen, engines);
    const activeRecipe = resolveActiveRecipe(gen, adapter);
    const mappedIdx = queueIndexMap.get(clip.id) ?? queueIndexMap.get(gen.id);
    const queuePos =
      typeof gen.queuePosition === 'number' && Number.isFinite(gen.queuePosition)
        ? gen.queuePosition === 0
          ? 1
          : gen.queuePosition
        : mappedIdx !== undefined
          ? mappedIdx + 1
          : null;

    items.push({
      clipId: clip.id,
      clipName: clip.name,
      trackId: clip.trackId,
      startSec: clip.startSec,
      endSec: Number((clip.startSec + clip.durationSec).toFixed(3)),
      queuePosition: queuePos,
      generation: gen,
      display,
      recipeName: activeRecipe?.name ?? formatRecipeShortName(gen.recipe) ?? null,
      staleVersionWarning: display.staleVersionWarning,
    });
  }

  // Sort items: running first, then by queue position (#1, #2, ...), then status/startSec
  const statusRank = (s: Generation['status']) => {
    if (s === 'running') return 0;
    if (s === 'queued') return 1;
    if (s === 'waiting_for_node') return 2;
    return 3;
  };
  items.sort((a, b) => {
    const aRunning = a.generation.status === 'running' ? 0 : 1;
    const bRunning = b.generation.status === 'running' ? 0 : 1;
    if (aRunning !== bRunning) return aRunning - bRunning;
    const qa = a.queuePosition ?? Number.MAX_SAFE_INTEGER;
    const qb = b.queuePosition ?? Number.MAX_SAFE_INTEGER;
    if (qa !== qb) return qa - qb;
    const sr = statusRank(a.generation.status) - statusRank(b.generation.status);
    if (sr !== 0) return sr;
    return a.startSec - b.startSec;
  });

  const groupsByKey = new Map<string, GenerationQueueNodeGroup>();

  // Preserve configured render node ordering first when those nodes have items
  const configuredByKey = new Map<string, RenderNodeConfig>();
  for (const node of renderNodes) {
    configuredByKey.set(node.id, node);
  }

  for (const item of items) {
    const nodeInfo = resolveNodeInfo(item.generation, renderNodes);
    const groupKey = nodeInfo.nodeId || nodeInfo.nodeName || '__unassigned__';
    let group = groupsByKey.get(groupKey);
    if (!group) {
      const cfgNode = nodeInfo.nodeId ? configuredByKey.get(nodeInfo.nodeId) : undefined;
      group = {
        groupKey,
        nodeId: nodeInfo.nodeId,
        nodeName: cfgNode?.name || nodeInfo.nodeName || 'Unassigned node',
        gpuLabel: cfgNode?.gpuLabel || nodeInfo.gpuLabel || null,
        nodeStatus: cfgNode?.status ?? nodeInfo.status ?? null,
        items: [],
      };
      groupsByKey.set(groupKey, group);
    }
    group.items.push(item);
  }

  const orderedGroups: GenerationQueueNodeGroup[] = [];
  for (const node of renderNodes) {
    const g = groupsByKey.get(node.id);
    if (g) {
      orderedGroups.push(g);
      groupsByKey.delete(node.id);
    }
  }
  for (const remaining of groupsByKey.values()) {
    orderedGroups.push(remaining);
  }
  return orderedGroups;
}

// ============================================================================
// Adapter-Driven Prompt Blocks, Recipes & Parameters with "· changed" Diff
// ============================================================================

export function formatRecipeShortName(recipe: Generation['recipe']): string | null {
  if (!recipe) return null;
  if (typeof recipe === 'string') return recipe;
  if (typeof recipe === 'object') {
    const rec = recipe as Record<string, unknown>;
    if (typeof rec.name === 'string' && rec.name.trim()) return rec.name.trim();
    if (typeof rec.id === 'string' && rec.id.trim()) return rec.id.trim();
  }
  return null;
}

export function resolveActiveRecipe(
  generation: Generation | null | undefined,
  adapter?: GenerationEngineManifest | null,
): { id: string; name: string; params: Record<string, unknown> } | null {
  if (!generation) return null;
  const recipes = adapter?.recipes ?? [];
  const rawRecipe = generation.recipe;

  if (typeof rawRecipe === 'string' && rawRecipe.trim()) {
    const key = rawRecipe.trim().toLowerCase();
    const matched = recipes.find(
      (r) => r.id.toLowerCase() === key || r.name.toLowerCase() === key,
    );
    if (matched) {
      return {
        id: matched.id,
        name: matched.name,
        params: matched.params ?? {},
      };
    }
    return { id: rawRecipe.trim(), name: rawRecipe.trim(), params: {} };
  }

  if (rawRecipe && typeof rawRecipe === 'object') {
    const recObj = rawRecipe as Record<string, unknown>;
    const recId = typeof recObj.id === 'string' ? recObj.id : '';
    const recName = typeof recObj.name === 'string' ? recObj.name : recId;
    const matched = recId
      ? recipes.find(
          (r) =>
            r.id.toLowerCase() === recId.toLowerCase() ||
            r.name.toLowerCase() === recName.toLowerCase(),
        )
      : undefined;
    if (matched) {
      return {
        id: matched.id,
        name: matched.name,
        params: matched.params ?? {},
      };
    }
    if (recName) {
      const inlineParams =
        recObj.params && typeof recObj.params === 'object' && !Array.isArray(recObj.params)
          ? (recObj.params as Record<string, unknown>)
          : {};
      return { id: recId || recName, name: recName, params: inlineParams };
    }
  }

  if (recipes.length === 1) {
    return {
      id: recipes[0].id,
      name: recipes[0].name,
      params: recipes[0].params ?? {},
    };
  }
  return null;
}

function getNormalizedManifestParams(
  adapter?: GenerationEngineManifest | null,
): Array<{ id: string; def: GenerationParamDef }> {
  if (!adapter) return [];
  if (Array.isArray(adapter.parameters) && adapter.parameters.length > 0) {
    return adapter.parameters.map((p, idx) => ({
      id: p.id || `param_${idx}`,
      def: p,
    }));
  }
  if (adapter.params && Object.keys(adapter.params).length > 0) {
    return Object.entries(adapter.params).map(([id, def]) => ({
      id: def.id || id,
      def,
    }));
  }
  return [];
}

function areParamValuesEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a === 'number' && typeof b === 'number') {
    return Math.abs(a - b) < 1e-9;
  }
  if (
    (typeof a === 'number' || typeof a === 'string') &&
    (typeof b === 'number' || typeof b === 'string')
  ) {
    return String(a) === String(b);
  }
  return JSON.stringify(a) === JSON.stringify(b);
}

export function formatGenerationParamValue(
  value: unknown,
  def?: Pick<GenerationParamDef, 'type' | 'unit' | 'options'>,
): string {
  if (value === undefined || value === null) return '—';
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (typeof value === 'number') {
    const numStr = Number.isInteger(value)
      ? String(value)
      : String(Number(value.toFixed(4)));
    return def?.unit ? `${numStr} ${def.unit}` : numStr;
  }
  const str = typeof value === 'string' ? value : JSON.stringify(value);
  if (def?.type === 'enum' && Array.isArray(def.options)) {
    for (const opt of def.options) {
      if (opt && typeof opt === 'object' && opt.value === str && opt.label) {
        return opt.label;
      }
    }
  }
  return def?.unit && !str.endsWith(def.unit) ? `${str} ${def.unit}` : str;
}

function humanizeIdentifier(id: string): string {
  const spaced = id.replace(/[_-]+/g, ' ').trim();
  if (!spaced) return id;
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

export function resolveGenerationPromptBlocks(
  generation: Generation | null | undefined,
  adapter?: GenerationEngineManifest | null,
  fallbackPrompt?: string | null,
): ResolvedPromptBlock[] {
  const recipeJson = generation?.recipeJson ?? {};
  const promptMapFromJson =
    recipeJson.promptBlocks &&
    typeof recipeJson.promptBlocks === 'object' &&
    !Array.isArray(recipeJson.promptBlocks)
      ? (recipeJson.promptBlocks as Record<string, unknown>)
      : recipeJson.prompts &&
          typeof recipeJson.prompts === 'object' &&
          !Array.isArray(recipeJson.prompts)
        ? (recipeJson.prompts as Record<string, unknown>)
        : {};
  const directBlocks = generation?.promptBlocks ?? {};

  const declaredBlocks: GenerationPromptBlockDef[] = [];
  const seenIds = new Set<string>();

  if (Array.isArray(adapter?.promptBlocks)) {
    for (const block of adapter.promptBlocks) {
      if (!block?.id || seenIds.has(block.id)) continue;
      seenIds.add(block.id);
      declaredBlocks.push(block);
    }
  }
  if (Array.isArray(adapter?.inputs)) {
    for (const slot of adapter.inputs) {
      if (slot.kind !== 'prompt_block' || !slot.id || seenIds.has(slot.id)) continue;
      seenIds.add(slot.id);
      declaredBlocks.push({
        id: slot.id,
        label: slot.name || slot.label || humanizeIdentifier(slot.id),
        role: slot.role || 'prompt',
        required: slot.required,
      });
    }
  }

  const readBlockText = (block: GenerationPromptBlockDef, index: number): string => {
    const candidates = [
      directBlocks[block.id],
      promptMapFromJson[block.id],
      recipeJson[block.id],
      block.role ? directBlocks[block.role] : undefined,
      block.role ? promptMapFromJson[block.role] : undefined,
    ];
    for (const val of candidates) {
      if (typeof val === 'string' && val.trim().length > 0) return val;
    }
    const roleLower = (block.role || block.id).toLowerCase();
    if (roleLower.includes('neg') || roleLower.includes('avoid')) {
      const neg =
        generation?.negativePrompt ??
        (typeof recipeJson.negativePrompt === 'string' ? recipeJson.negativePrompt : undefined) ??
        (typeof recipeJson.negative_prompt === 'string' ? recipeJson.negative_prompt : undefined);
      if (typeof neg === 'string' && neg.trim().length > 0) return neg;
    } else if (
      index === 0 ||
      roleLower === 'prompt' ||
      roleLower === 'primary' ||
      roleLower === 'scene'
    ) {
      const primary = generation?.prompt ?? fallbackPrompt;
      if (typeof primary === 'string' && primary.trim().length > 0) return primary;
    }
    return '';
  };

  if (declaredBlocks.length > 0) {
    return declaredBlocks
      .map((block, idx) => ({
        id: block.id,
        label: block.label || block.name || humanizeIdentifier(block.id),
        role: block.role || 'prompt',
        text: readBlockText(block, idx),
      }))
      .filter((b) => b.text.length > 0 || declaredBlocks.length > 0);
  }

  // Fallback when no adapter promptBlocks declared
  const out: ResolvedPromptBlock[] = [];
  const primaryText = generation?.prompt || fallbackPrompt || '';
  if (primaryText.trim()) {
    out.push({ id: 'prompt', label: 'Prompt', role: 'primary', text: primaryText });
  }
  const negText =
    generation?.negativePrompt ||
    (typeof recipeJson.negativePrompt === 'string' ? recipeJson.negativePrompt : '') ||
    (typeof recipeJson.negative_prompt === 'string' ? recipeJson.negative_prompt : '');
  if (negText.trim()) {
    out.push({
      id: 'negative_prompt',
      label: 'Negative prompt',
      role: 'negative',
      text: negText,
    });
  }
  return out;
}

export function resolveGenerationParameters(
  generation: Generation | null | undefined,
  adapter?: GenerationEngineManifest | null,
): ResolvedGenerationParam[] {
  if (!generation && !adapter) return [];

  const recipeJson = generation?.recipeJson ?? {};
  const recipeInlineParams =
    generation?.recipe &&
    typeof generation.recipe === 'object' &&
    'params' in generation.recipe &&
    generation.recipe.params &&
    typeof generation.recipe.params === 'object'
      ? (generation.recipe.params as Record<string, unknown>)
      : {};
  const activeRecipe = resolveActiveRecipe(generation, adapter);
  const recipeDefaults = activeRecipe?.params ?? {};

  const lookupCurrentValue = (id: string): unknown => {
    if (id in recipeJson && recipeJson[id] !== undefined) return recipeJson[id];
    if (id in recipeInlineParams && recipeInlineParams[id] !== undefined) {
      return recipeInlineParams[id];
    }
    if (id === 'seed' && generation?.seed !== undefined) return generation.seed;
    if ((id === 'cfg' || id === 'guidance') && generation?.cfg !== undefined) {
      return generation.cfg;
    }
    if (id === 'union' && generation?.union !== undefined) return generation.union;
    return undefined;
  };

  const manifestParams = getNormalizedManifestParams(adapter);
  const result: ResolvedGenerationParam[] = [];
  const seen = new Set<string>();

  for (const { id, def } of manifestParams) {
    seen.add(id);
    const hasRecipeDefault = id in recipeDefaults && recipeDefaults[id] !== undefined;
    const baseline = hasRecipeDefault ? recipeDefaults[id] : def.default;
    const explicit = lookupCurrentValue(id);
    const effectiveValue = explicit !== undefined ? explicit : baseline;
    const changed =
      explicit !== undefined &&
      baseline !== undefined &&
      !areParamValuesEqual(explicit, baseline);

    result.push({
      id,
      label: def.label || humanizeIdentifier(id),
      type: def.type,
      value: effectiveValue,
      formattedValue: formatGenerationParamValue(effectiveValue, def),
      unit: def.unit,
      defaultValue: def.default,
      recipeDefaultValue: hasRecipeDefault ? recipeDefaults[id] : undefined,
      changed,
    });
  }

  // Fallback for extra parameters present on generation when no adapter or undeclared keys exist
  const extraEntries: Array<[string, unknown]> = [];
  if (generation?.seed !== undefined && !seen.has('seed')) {
    extraEntries.push(['seed', generation.seed]);
  }
  if (generation?.cfg !== undefined && !seen.has('cfg') && !seen.has('guidance')) {
    extraEntries.push(['cfg', generation.cfg]);
  }
  if (generation?.union !== undefined && !seen.has('union')) {
    extraEntries.push(['union', generation.union]);
  }
  for (const [k, v] of Object.entries(recipeJson)) {
    if (seen.has(k) || INTERNAL_RECIPE_KEYS.has(k)) continue;
    if (v === undefined || v === null || typeof v === 'object') continue;
    extraEntries.push([k, v]);
  }

  for (const [id, val] of extraEntries) {
    seen.add(id);
    const type: ResolvedGenerationParam['type'] =
      typeof val === 'boolean'
        ? 'boolean'
        : typeof val === 'number'
          ? Number.isInteger(val)
            ? 'integer'
            : 'number'
          : 'string';
    const hasRecipeDefault = id in recipeDefaults && recipeDefaults[id] !== undefined;
    const changed =
      hasRecipeDefault && !areParamValuesEqual(val, recipeDefaults[id]);
    result.push({
      id,
      label: humanizeIdentifier(id),
      type,
      value: val,
      formattedValue: formatGenerationParamValue(val, { type }),
      recipeDefaultValue: hasRecipeDefault ? recipeDefaults[id] : undefined,
      changed,
    });
  }

  return result;
}

export function buildGenerationSettingsJson(
  clip: TimelineClip | null,
  generation: Generation | null | undefined,
  adapter: GenerationEngineManifest | null,
  refs: readonly ClipRef[],
): Record<string, unknown> {
  const promptBlocks = resolveGenerationPromptBlocks(generation, adapter);
  const params = resolveGenerationParameters(generation, adapter);
  const paramRecord: Record<string, unknown> = {};
  for (const p of params) {
    paramRecord[p.id] = p.value;
  }
  const promptRecord: Record<string, string> = {};
  for (const b of promptBlocks) {
    if (b.text) promptRecord[b.id] = b.text;
  }

  return {
    clipId: clip?.id ?? null,
    engineId: adapter?.id ?? generation?.engineId ?? generation?.generator ?? null,
    recipe: formatRecipeShortName(generation?.recipe),
    prompt: generation?.prompt ?? promptBlocks[0]?.text ?? null,
    promptBlocks: promptRecord,
    params: paramRecord,
    refs: refs.map((r) => ({
      id: r.id,
      role: r.role,
      path: r.path,
      ...(r.pinned ? { pinned: true } : {}),
      ...(r.sha256 ? { sha256: r.sha256 } : {}),
      ...(r.keyframeIndex !== undefined ? { keyframeIndex: r.keyframeIndex } : {}),
      ...(r.sourceSequenceFrame !== undefined
        ? { sourceSequenceFrame: r.sourceSequenceFrame }
        : r.sourceClayFrame !== undefined
          ? { sourceClayFrame: r.sourceClayFrame }
          : {}),
    })),
  };
}

// ============================================================================
// Adapter-Driven Read-Only References, Keyframe Mapping & Camera Path Helpers
// ============================================================================

export function resolveRefRoleLabel(
  ref: ClipRef,
  adapter?: GenerationEngineManifest | null,
): string {
  const inputs = adapter?.inputs ?? [];
  const matchedSlot = inputs.find(
    (slot) =>
      (ref.slotId && slot.id === ref.slotId) ||
      slot.id === ref.role ||
      (slot.role && slot.role === ref.role),
  );
  if (matchedSlot) {
    return matchedSlot.name || matchedSlot.label || humanizeIdentifier(matchedSlot.id);
  }
  const key = ref.role.toLowerCase();
  if (BASE_REF_ROLE_LABELS[key]) return BASE_REF_ROLE_LABELS[key];
  return humanizeIdentifier(ref.role);
}

export function formatKeyframeSourceMapping(
  ref: ClipRef,
  frameIndexing?: Partial<FrameIndexing> | null,
): string | null {
  if (ref.keyframeIndex === undefined) return null;
  const seqBase = frameIndexing?.sequenceIndexBase ?? 1;
  const kfBase = frameIndexing?.keyframeIndexBase ?? 0;
  const expectedOffset = seqBase - kfBase;
  const seqFrame =
    ref.sourceSequenceFrame ?? ref.sourceClayFrame ?? ref.keyframeIndex + expectedOffset;
  const kfTag = `kf-f${String(ref.keyframeIndex).padStart(3, '0')}`;
  const seqTag = `seq/${String(seqFrame).padStart(4, '0')}.png`;
  return `${kfTag} -> ${seqTag}`;
}

export function formatCameraPathSummary(ref: ClipRef): string | null {
  const meta = ref.cameraMeta;
  if (!meta) return null;
  const parts: string[] = [];
  const count = meta.frameCount ?? meta.points?.length;
  if (typeof count === 'number' && count > 0) {
    parts.push(`${count} frames`);
  }
  let fovMin = meta.fovMin;
  let fovMax = meta.fovMax;
  if ((fovMin === undefined || fovMax === undefined) && meta.points?.length) {
    const fovs = meta.points
      .map((p) => p.fov)
      .filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
    if (fovs.length > 0) {
      fovMin = Math.min(...fovs);
      fovMax = Math.max(...fovs);
    }
  }
  if (typeof fovMin === 'number' && typeof fovMax === 'number') {
    const lo = Math.round(fovMin);
    const hi = Math.round(fovMax);
    parts.push(lo === hi ? `FOV ${lo}°` : `FOV ${lo}–${hi}°`);
  }
  return parts.length > 0 ? parts.join(' · ') : null;
}

export function classifyClipRefKind(
  ref: ClipRef,
  mediaBin: readonly MediaAsset[] = [],
): ResolvedClipRefItem['kind'] {
  const roleLower = ref.role.toLowerCase();
  if (roleLower === 'camera' || roleLower === 'camera_path' || CAMERA_EXT_RE.test(ref.path)) {
    return 'camera';
  }
  if (roleLower === 'audio' || AUDIO_EXT_RE.test(ref.path)) {
    return 'audio';
  }
  if (
    roleLower === 'video' ||
    roleLower === 'structure_pass' ||
    roleLower === 'structure_video' ||
    VIDEO_EXT_RE.test(ref.path) ||
    ref.mimeType?.startsWith('video/')
  ) {
    return 'video';
  }
  const linkedAsset = ref.mediaId ? mediaBin.find((m) => m.id === ref.mediaId) : undefined;
  if (linkedAsset?.kind === 'video') return 'video';
  if (linkedAsset?.kind === 'audio') return 'audio';
  if (
    linkedAsset?.kind === 'image' ||
    IMAGE_EXT_RE.test(ref.path) ||
    ref.path.startsWith('data:image/') ||
    ref.mimeType?.startsWith('image/')
  ) {
    return 'image';
  }
  if (
    roleLower === 'original_reference' ||
    roleLower === 'start_frame' ||
    roleLower === 'end_frame' ||
    roleLower === 'keyframe' ||
    roleLower === 'style' ||
    roleLower === 'character' ||
    roleLower === 'depth' ||
    roleLower === 'normals' ||
    roleLower === 'mask'
  ) {
    return 'image';
  }
  return 'other';
}

export function resolveClipRefUrls(
  projectSlug: string,
  ref: ClipRef,
  mediaBin: readonly MediaAsset[] = [],
): { thumbUrl: string | null; previewUrl: string | null } {
  const isDirectUrl = (p?: string) =>
    Boolean(
      p &&
        (p.startsWith('data:') ||
          p.startsWith('blob:') ||
          p.startsWith('http://') ||
          p.startsWith('https://') ||
          p.startsWith('./') ||
          p.startsWith('/')),
    );

  const directThumb = isDirectUrl(ref.thumbPath) ? ref.thumbPath! : null;
  const directPath = isDirectUrl(ref.path) ? ref.path : null;

  const asset =
    (ref.mediaId ? mediaBin.find((m) => m.id === ref.mediaId) : undefined) ??
    mediaBin.find(
      (m) => m.relPath.replace(/\\/g, '/') === ref.path.replace(/\\/g, '/'),
    ) ??
    null;

  if (asset) {
    const streamUrl = API_ROUTES.mediaStream(projectSlug, asset.id);
    const thumbUrl =
      directThumb ||
      (asset.thumbRelPath
        ? API_ROUTES.mediaThumb(projectSlug, asset.id)
        : asset.kind === 'image' || asset.kind === 'generated'
          ? streamUrl
          : null);
    return {
      thumbUrl,
      previewUrl: directPath || streamUrl,
    };
  }

  return {
    thumbUrl: directThumb || (directPath && !CAMERA_EXT_RE.test(directPath) ? directPath : null),
    previewUrl: directPath,
  };
}

export function hasOriginalRefHashMismatch(
  clip: TimelineClip | null,
  refs: readonly ClipRef[],
  lintIssues: readonly LintIssue[] = [],
): boolean {
  const pinnedOrig = refs.find((r) => r.role === 'original_reference');
  if (pinnedOrig?.sha256 && clip) {
    const activeTake = clip.activeTakeId
      ? clip.takes?.find((t) => t.id === clip.activeTakeId)
      : clip.takes?.[clip.takes.length - 1];
    if (activeTake?.originalRefHash && activeTake.originalRefHash !== pinnedOrig.sha256) {
      return true;
    }
    if (
      clip.generation?.originalRefHash &&
      clip.generation.originalRefHash !== pinnedOrig.sha256
    ) {
      return true;
    }
  }
  if (clip) {
    return lintIssues.some(
      (i) => i.code === 'original_reference_hash_mismatch' && i.clipId === clip.id,
    );
  }
  return false;
}

export function resolveClipReferences(params: {
  projectSlug: string;
  clip: TimelineClip | null;
  refs: readonly ClipRef[];
  adapter?: GenerationEngineManifest | null;
  mediaBin?: readonly MediaAsset[];
  frameIndexing?: Partial<FrameIndexing> | null;
  lintIssues?: readonly LintIssue[];
}): ResolvedClipRefItem[] {
  const {
    projectSlug,
    clip,
    refs,
    adapter = null,
    mediaBin = [],
    frameIndexing = null,
    lintIssues = [],
  } = params;

  const seqBase = frameIndexing?.sequenceIndexBase ?? 1;
  const kfBase = frameIndexing?.keyframeIndexBase ?? 0;
  const expectedOffset = seqBase - kfBase;

  const adapterInputs = adapter?.inputs ?? [];
  const getManifestSlotOrder = (ref: ClipRef): number => {
    if (adapterInputs.length === 0) return Number.MAX_SAFE_INTEGER;
    const idx = adapterInputs.findIndex(
      (slot) =>
        (ref.slotId && slot.id === ref.slotId) ||
        slot.id === ref.role ||
        (slot.role && slot.role === ref.role),
    );
    return idx === -1 ? Number.MAX_SAFE_INTEGER : idx;
  };

  const orderedRefs =
    adapterInputs.length > 0
      ? refs
          .map((ref, originalIndex) => ({
            ref,
            originalIndex,
            slotOrder: getManifestSlotOrder(ref),
          }))
          .sort((a, b) =>
            a.slotOrder !== b.slotOrder
              ? a.slotOrder - b.slotOrder
              : a.originalIndex - b.originalIndex,
          )
          .map((entry) => entry.ref)
      : refs;

  const formatOffByOneCopy = (kfIdx: number, expectedSeq: number): string => {
    const fTag = `f${String(kfIdx).padStart(3, '0')}`;
    const seqFile = `seq/${String(expectedSeq).padStart(4, '0')}.png`;
    return `Keyframe kf-${fTag} doesn't match its source frame (${fTag} = ${seqFile}).`;
  };

  return orderedRefs.map((ref) => {
    const roleLabel = resolveRefRoleLabel(ref, adapter);
    const displayName =
      ref.label || ref.path.split(/[\\/]/).pop() || ref.path;
    const isPinnedOriginal =
      ref.role === 'original_reference' && ref.pinned !== false;
    const kind = classifyClipRefKind(ref, mediaBin);
    const { thumbUrl, previewUrl } = resolveClipRefUrls(projectSlug, ref, mediaBin);
    const sourceFrameMapping = formatKeyframeSourceMapping(ref, frameIndexing);

    // Check lint issues (sobel_frame_off_by_one / keyframe_clay_off_by_one) or direct offset mismatch
    let offByOneWarning: string | null = null;
    const matchedLint = lintIssues.find(
      (issue) =>
        (issue.code === 'sobel_frame_off_by_one' ||
          issue.code === 'keyframe_clay_off_by_one') &&
        (!clip || !issue.clipId || issue.clipId === clip.id) &&
        (!issue.details?.refId || issue.details.refId === ref.id),
    );
    if (matchedLint) {
      if (ref.keyframeIndex !== undefined) {
        const expectedSeq = ref.keyframeIndex + expectedOffset;
        offByOneWarning = formatOffByOneCopy(ref.keyframeIndex, expectedSeq);
      } else {
        offByOneWarning =
          matchedLint.message?.trim() ||
          "Keyframe doesn't match its source frame.";
      }
    } else if (ref.keyframeIndex !== undefined) {
      const expectedSeq = ref.keyframeIndex + expectedOffset;
      if (ref.sobelFrameIndex !== undefined && ref.sobelFrameIndex !== expectedSeq) {
        offByOneWarning = formatOffByOneCopy(ref.keyframeIndex, expectedSeq);
      } else {
        const actualSeq = ref.sourceSequenceFrame ?? ref.sourceClayFrame;
        if (actualSeq !== undefined && actualSeq !== expectedSeq) {
          offByOneWarning = formatOffByOneCopy(ref.keyframeIndex, expectedSeq);
        }
      }
    }

    const isRangeOnly = Boolean(
      ref.rangeOnly ||
        (ref.tIn !== undefined && ref.tOut !== undefined) ||
        ref.timeSec !== undefined,
    );

    return {
      ref,
      roleLabel,
      displayName,
      isPinnedOriginal,
      kind,
      thumbUrl,
      previewUrl,
      sourceFrameMapping,
      offByOneWarning,
      cameraSummary: kind === 'camera' ? formatCameraPathSummary(ref) : null,
      cameraPoints: ref.cameraMeta?.points ?? [],
      isRangeOnly,
      rangeTIn: ref.tIn ?? ref.timeSec,
      rangeTOut: ref.tOut ?? ref.tIn ?? ref.timeSec,
    };
  });
}

// ============================================================================
// Shot Card Resolution (100% Generic — Zero Hardcoded Gate Names)
// ============================================================================

export function inferVerdictTone(verdict?: string | null): 'ok' | 'warn' | 'err' | 'muted' {
  if (!verdict) return 'muted';
  const v = verdict.trim().toLowerCase();
  if (/^(pass|passed|approved|ok|go|ready|done)\b/.test(v)) return 'ok';
  if (/^(fail|failed|reject|rejected|block|blocked|no-go|error)\b/.test(v)) return 'err';
  if (/^(warn|warning|review|needs|pending|hold|revise)\b/.test(v)) return 'warn';
  return 'muted';
}

export function resolveShotCardDisplay(
  shotCard: ShotCard | null | undefined,
  generation?: Generation | null,
  configuredGates: readonly GateConfig[] = [],
): ResolvedShotCardDisplay | null {
  if (!shotCard) return null;

  const stage = shotCard.stage?.trim() || null;
  const taskKey = (shotCard.taskKey || shotCard.task)?.trim() || null;
  const verdict =
    (shotCard.verdict || shotCard.criticVerdict || generation?.gateVerdict)?.trim() || null;
  const summary = (shotCard.summary || shotCard.idea)?.trim() || null;
  const ownerAgent = shotCard.ownerAgent?.trim() || null;
  const version = shotCard.version?.trim() || null;
  const notes = shotCard.notes?.trim() || null;

  const gates: ResolvedShotGateVerdict[] = [];
  const seenNames = new Set<string>();

  if (Array.isArray(shotCard.gateVerdicts)) {
    shotCard.gateVerdicts.forEach((entry, idx) => {
      if (!entry?.name || !entry?.verdict) return;
      const key = entry.gateId || `${entry.name}_${idx}`;
      seenNames.add(entry.name.toLowerCase());
      gates.push({
        key,
        name: entry.name,
        stage: entry.stage,
        verdict: entry.verdict,
        tone: inferVerdictTone(entry.verdict),
      });
    });
  } else if (shotCard.gateVerdicts && typeof shotCard.gateVerdicts === 'object') {
    for (const [gateKey, gateVerdict] of Object.entries(shotCard.gateVerdicts)) {
      if (typeof gateVerdict !== 'string' || !gateVerdict.trim()) continue;
      const cfg = configuredGates.find(
        (g) => g.id === gateKey || g.name.toLowerCase() === gateKey.toLowerCase(),
      );
      const displayName = cfg?.name || humanizeIdentifier(gateKey);
      seenNames.add(displayName.toLowerCase());
      gates.push({
        key: gateKey,
        name: displayName,
        stage: cfg?.stage,
        verdict: gateVerdict.trim(),
        tone: inferVerdictTone(gateVerdict),
      });
    }
  }

  // If no explicit gateVerdicts map, map configured gate for current stage if verdict exists
  if (gates.length === 0 && verdict) {
    const matchedGate = stage
      ? configuredGates.find((g) => g.stage.toLowerCase() === stage.toLowerCase())
      : undefined;
    const label = matchedGate?.name || (stage ? `${stage} verdict` : 'Verdict');
    if (!seenNames.has(label.toLowerCase())) {
      gates.push({
        key: matchedGate?.id || 'stage_verdict',
        name: label,
        stage: matchedGate?.stage ?? stage ?? undefined,
        verdict,
        tone: inferVerdictTone(verdict),
      });
    }
  }

  const barSecondLineParts = [stage, taskKey, verdict].filter(
    (p): p is string => Boolean(p),
  );

  return {
    barSecondLine: barSecondLineParts.length > 0 ? barSecondLineParts.join(' · ') : null,
    stage,
    taskKey,
    verdict,
    verdictTone: inferVerdictTone(verdict),
    summary,
    ownerAgent,
    version,
    notes,
    gates,
  };
}

// ============================================================================
// Calm Failure Sentence & Camera SVG Polyline Normalization
// ============================================================================

export function buildCalmGenerationFailureSentence(reason?: string | null): string {
  const raw = (reason || '').replace(/\s+/g, ' ').trim();
  if (!raw) return 'Generation stopped before finishing.';
  const lower = raw.toLowerCase();
  if (lower.includes('out of memory') || lower.includes('oom') || lower.includes('vram')) {
    return 'Generation ran out of GPU memory on the render node.';
  }
  if (lower.includes('timeout') || lower.includes('timed out')) {
    return 'Generation timed out while waiting for the render node.';
  }
  if (lower.includes('econnrefused') || lower.includes('unreachable') || lower.includes('offline')) {
    return 'The configured render node could not be reached.';
  }
  if (lower.includes('cancel')) {
    return 'Generation was cancelled before completion.';
  }
  const firstSentence = raw.split(/(?<=[.!?])\s+/)[0] || raw;
  const clipped =
    firstSentence.length > 140
      ? `${firstSentence.slice(0, 137).trimEnd()}…`
      : firstSentence;
  return /[.!?…]$/.test(clipped) ? clipped : `${clipped}.`;
}

export interface NormalizedSvgCameraPath {
  polylinePoints: string;
  mappedPoints: Array<{ sx: number; sy: number; t?: number; fov?: number }>;
}

export function normalizeCameraPathToSvg(
  points: readonly CameraPathPoint[],
  width = 320,
  height = 180,
  pad = 22,
): NormalizedSvgCameraPath {
  if (!points || points.length === 0) {
    return { polylinePoints: '', mappedPoints: [] };
  }
  const xs = points.map((p) => p.x);
  // Top-view projection uses (x, z) when z is present, otherwise (x, y)
  const ys = points.map((p) => (typeof p.z === 'number' ? p.z : p.y ?? 0));
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  const spanX = Math.max(1e-4, maxX - minX);
  const spanY = Math.max(1e-4, maxY - minY);
  const usableW = Math.max(10, width - pad * 2);
  const usableH = Math.max(10, height - pad * 2);
  const scale = Math.min(usableW / spanX, usableH / spanY);
  const offsetX = pad + (usableW - spanX * scale) / 2;
  const offsetY = pad + (usableH - spanY * scale) / 2;

  const mappedPoints = points.map((p, idx) => {
    const sx = Number((offsetX + (xs[idx] - minX) * scale).toFixed(1));
    const sy = Number((height - (offsetY + (ys[idx] - minY) * scale)).toFixed(1));
    return { sx, sy, t: p.t, fov: p.fov };
  });

  return {
    polylinePoints: mappedPoints.map((pt) => `${pt.sx},${pt.sy}`).join(' '),
    mappedPoints,
  };
}
