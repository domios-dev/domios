import { API_ROUTES } from '../../shared/api-contract';
import type {
  CameraPathPoint,
  ClipRef,
  EngineAdapterManifest,
  EngineParameter,
  Generation,
  MediaAsset,
  ProjectState,
  RenderNodeConfig,
  TimelineClip,
} from '../../shared/schema';
import { humanizeIdentifier } from './generation-labels';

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

export * from './generation-references';
