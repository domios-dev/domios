import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  IconCheck,
  IconCopy,
  IconCpu,
  IconDownload,
  IconFolder,
  IconKey,
  IconPencil,
  IconPlus,
  IconPlugConnected,
  IconSend,
  IconServer,
  IconShieldCheck,
  IconTarget,
  IconTrash,
  IconX,
} from '@tabler/icons-react';
import './SettingsView.css';
import type { SourceTransportKind } from '../../shared/schema';

// ============================================================================
// Public Types & Studio Config / Engine Adapter Contracts
// ============================================================================

export type SettingsSectionId =
  | 'project'
  | 'libraries'
  | 'nodes'
  | 'engines'
  | 'gates'
  | 'destinations'
  | 'delivery'
  | 'import';

export interface ProjectSettingsConfig {
  root: string;
  defaultFps: 12 | 15 | 24 | 25 | 30 | 60;
  defaultDestination: string;
  musicLockFile: string;
  sequenceIndexBase?: 0 | 1;
  keyframeIndexBase?: 0 | 1;
}

export interface LibrarySettingsItem {
  id: string;
  name: string;
  root: string;
  readOnly: boolean;
  mode: 'copy' | 'reference';
}

export type RenderNodeStatus = 'online' | 'busy' | 'offline' | 'not_tested';

export const RENDER_NODE_TRANSPORT_OPTIONS: ReadonlyArray<{
  value: SourceTransportKind;
  label: string;
  shortLabel: string;
  placeholder: string;
}> = [
  {
    value: 'http',
    label: 'HTTP API',
    shortLabel: 'HTTP API',
    placeholder: 'https://host:port',
  },
  {
    value: 'local',
    label: 'Local process / file drop',
    shortLabel: 'Local process',
    placeholder: './inbox/renders',
  },
  {
    value: 'mesh',
    label: 'Domios mesh peer',
    shortLabel: 'Mesh peer',
    placeholder: 'mesh://peer-node',
  },
  {
    value: 'handle',
    label: 'Open handle',
    shortLabel: 'Open handle',
    placeholder: 'agent-tab',
  },
];

export function formatTransportKindLabel(kind?: SourceTransportKind | null): string {
  const match = RENDER_NODE_TRANSPORT_OPTIONS.find((opt) => opt.value === kind);
  return match ? match.label : 'HTTP API';
}

export interface RenderNodeConfig {
  id: string;
  name: string;
  address: string;
  transportKind?: SourceTransportKind;
  engines: string[];
  concurrency: number;
  gpuLabel: string;
  status?: RenderNodeStatus;
  lastTestMessage?: string;
  lastTestDetails?: string;
  secretName?: string;
}

export interface GateConfig {
  id: string;
  name: string;
  stage: string;
  verdictWords: string[];
  blocks: 'queue' | 'export' | 'none';
}

export type DestinationFraming = 'crop' | 'blurred-fill' | 'letterbox';

export interface DestinationConfig {
  id: string;
  name: string;
  width: number;
  height: number;
  aspectRatio: string;
  fps: 12 | 15 | 24 | 25 | 30 | 60;
  lufsTarget: number;
  truePeakLimit: number;
  framing: DestinationFraming;
  guidePasses: string[];
  revealFlags: string[];
  includeGuidePasses?: boolean;
  includeReveal?: boolean;
  safeAreaTemplate: string;
  scaleFilter?: string;
  writeFinishJson?: boolean;
  softSubtitles?: boolean;
  presetKey?: string;
  safeZone?: unknown;
  isTemplate?: boolean;
  readOnly?: boolean;
  _rawTemplate?: Record<string, unknown>;
}

export interface DeliveryTargetConfig {
  id: string;
  name: string;
  pluginCapability: string;
  verifyAudio: boolean;
  verifyLoudness: boolean;
  ready?: boolean;
  secretName?: string;
}

export interface SequenceImportAdapterConfig {
  id: string;
  name: string;
  patterns: string[];
  passNames: string[];
  numberingBase: 0 | 1;
  cameraFile: string;
  beatGridFile: string;
}

export interface RunFolderImporterConfig {
  id: string;
  name: string;
  folderPattern: string;
  manifestFile: string;
  outputPattern: string;
  importReferences: boolean;
}

export interface ImportSettingsConfig {
  sequenceAdapters: SequenceImportAdapterConfig[];
  runFolderImporters: RunFolderImporterConfig[];
}

export interface StudioSettingsConfig {
  project: ProjectSettingsConfig;
  libraries: LibrarySettingsItem[];
  nodes: RenderNodeConfig[];
  gates: GateConfig[];
  destinations: DestinationConfig[];
  delivery: DeliveryTargetConfig[];
  import: ImportSettingsConfig;
}

// --- Adapter Manifest Types (Adapter UI Note §5) ---

export interface EngineInputSlot {
  id: string;
  name?: string;
  label?: string;
  kind: string;
  role?: string;
  cardinality?: 'single' | 'multiple';
  required?: boolean;
  multiple?: boolean;
  description?: string;
}

export interface EnginePromptBlock {
  id: string;
  label?: string;
  role?: string;
  required?: boolean;
  multiline?: boolean;
}

export interface EngineParamDef {
  id?: string;
  label?: string;
  type: 'integer' | 'number' | 'string' | 'boolean' | 'enum';
  default?: unknown;
  min?: number;
  max?: number;
  step?: number;
  unit?: string;
  options?: string[];
  description?: string;
}

export interface EngineOutputDef {
  id?: string;
  kind: string;
  format?: string;
  mimeTypes?: string[];
  filenamePattern?: string;
  label?: string;
}

export interface EngineTransport {
  type?: string;
  kind?: string;
  endpoint?: string;
  submitPath?: string;
  timeoutSec?: number;
  pollIntervalMs?: number;
  secretName?: string;
  authSecretRef?: string;
}

export interface EngineCapabilities {
  progress?: boolean;
  eta?: boolean;
  thumbnail?: boolean;
  cancel?: boolean;
  streamingPreview?: boolean;
  batch?: boolean;
  seedControl?: boolean;
  [key: string]: boolean | undefined;
}

export interface EngineRecipe {
  id: string;
  name: string;
  description?: string;
  params?: Record<string, unknown>;
}

export interface EngineManifest {
  id: string;
  name: string;
  adapterType?: string;
  version: string;
  description?: string;
  structureKinds?: string[];
  inputs?: EngineInputSlot[];
  promptBlocks?: EnginePromptBlock[];
  params?: Record<string, EngineParamDef>;
  parameters?: EngineParamDef[];
  outputs?: EngineOutputDef | EngineOutputDef[];
  transport?: EngineTransport;
  capabilities?: EngineCapabilities;
  secretName?: string;
  recipes?: EngineRecipe[];
}

export interface EngineValidationIssue {
  pointer: string;
  message: string;
}

export interface EngineValidationResult {
  valid: boolean;
  summary: string;
  errors: EngineValidationIssue[];
}

export interface EngineEntry {
  manifest: EngineManifest;
  validation?: EngineValidationResult;
  recipes?: EngineRecipe[];
}

export interface SettingsViewProps {
  onClose: () => void;
  initialSection?: SettingsSectionId;
  initialConfig?: StudioSettingsConfig;
  initialEngines?: readonly (EngineManifest | EngineEntry)[];
  fetchImpl?: typeof fetch;
  onConfigSaved?: (config: StudioSettingsConfig) => void;
  className?: string;
}

// ============================================================================
// Pure Adapter Manifest Validation & Capability Helpers (Tested in unit suite)
// ============================================================================

const CAPABILITY_LABELS: Record<string, string> = {
  progress: 'Progress updates',
  eta: 'Estimated time remaining',
  thumbnail: 'Live thumbnails',
  cancel: 'Cancel running job',
  streamingPreview: 'Streaming preview',
  batch: 'Batch execution',
  seedControl: 'Deterministic seed control',
};

function parseSecretName(raw?: string): string | undefined {
  if (!raw || !raw.trim()) return undefined;
  return raw.trim().replace(/^Uses secret\s+/i, '').trim() || undefined;
}

function formatSecretRef(name?: string): string | undefined {
  const clean = parseSecretName(name);
  return clean ? `Uses secret ${clean}` : undefined;
}

function getManifestAdapterType(manifest: EngineManifest): string {
  return manifest.adapterType || manifest.transport?.kind || manifest.transport?.type || 'custom';
}

function getManifestParamsEntries(manifest: EngineManifest): Array<[string, EngineParamDef]> {
  if (manifest.params && Object.keys(manifest.params).length > 0) {
    return Object.entries(manifest.params);
  }
  if (Array.isArray(manifest.parameters)) {
    return manifest.parameters.map((p, idx) => [p.id || `param_${idx}`, p]);
  }
  return [];
}

function getManifestOutputs(manifest: EngineManifest): EngineOutputDef[] {
  if (!manifest.outputs) return [];
  return Array.isArray(manifest.outputs) ? manifest.outputs : [manifest.outputs];
}

export function deriveAspectRatioFromDimensions(width: number, height: number): string {
  const w = Math.max(1, Math.round(Number(width) || 0));
  const h = Math.max(1, Math.round(Number(height) || 0));
  const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));
  const divisor = gcd(w, h);
  return `${Math.round(w / divisor)}:${Math.round(h / divisor)}`;
}

export function humanizeManifestKey(raw: string): string {
  const cleaned = raw.replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) return raw;
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
}

const SAFE_AREA_TEMPLATE_OPTIONS: ReadonlyArray<{ value: string; label: string }> = [
  { value: 'standard-16x9', label: '16:9 standard' },
  { value: 'vertical-9x16', label: '9:16 social' },
  { value: 'centered-4x5-in-9x16', label: '9:16 centered 4:5' },
  { value: 'feed-4x5', label: '4:5 feed' },
  { value: 'square-1x1', label: '1:1 square' },
  { value: 'none', label: 'None' },
];

function normalizeSafeAreaOptionValue(raw: string | undefined, aspect: string): string {
  if (!raw || raw === 'none') return raw === 'none' ? 'none' : aspect === '9:16' ? 'vertical-9x16' : aspect === '4:5' ? 'feed-4x5' : aspect === '1:1' ? 'square-1x1' : 'standard-16x9';
  const lower = raw.toLowerCase();
  if (lower.includes('4x5') && lower.includes('9x16')) return 'centered-4x5-in-9x16';
  if (lower.includes('9:16') || lower.includes('9x16') || lower.includes('vertical')) return 'vertical-9x16';
  if (lower.includes('4:5') || lower.includes('4x5') || lower.includes('feed')) return 'feed-4x5';
  if (lower.includes('1:1') || lower.includes('1x1') || lower.includes('square')) return 'square-1x1';
  if (lower.includes('16:9') || lower.includes('16x9')) return 'standard-16x9';
  return raw;
}

export function normalizeServerConfigToSettings(raw: Record<string, unknown>): StudioSettingsConfig {
  const defaults = createDefaultStudioConfig();
  const src = (raw.config && typeof raw.config === 'object' ? raw.config : raw) as Record<
    string,
    unknown
  >;

  const rawProj = (src.project && typeof src.project === 'object' ? src.project : {}) as Record<
    string,
    unknown
  >;
  const project: ProjectSettingsConfig = {
    root: typeof rawProj.root === 'string' && rawProj.root ? rawProj.root : defaults.project.root,
    defaultFps:
      rawProj.defaultFps === 24 || rawProj.defaultFps === 60 ? rawProj.defaultFps : 30,
    defaultDestination:
      typeof rawProj.defaultDestination === 'string' && rawProj.defaultDestination
        ? rawProj.defaultDestination
        : defaults.project.defaultDestination,
    musicLockFile:
      typeof rawProj.musicLockFileName === 'string' && rawProj.musicLockFileName
        ? rawProj.musicLockFileName
        : typeof rawProj.musicLockFile === 'string' && rawProj.musicLockFile
          ? rawProj.musicLockFile
          : defaults.project.musicLockFile,
    sequenceIndexBase: rawProj.sequenceIndexBase === 0 ? 0 : 1,
    keyframeIndexBase: rawProj.keyframeIndexBase === 1 ? 1 : 0,
  };

  const rawLibs = Array.isArray(src.libraries) ? src.libraries : [];
  const libraries: LibrarySettingsItem[] = rawLibs.map((item, idx) => {
    const l = item as Record<string, unknown>;
    const modeVal = l.importMode ?? l.mode;
    return {
      id: typeof l.id === 'string' ? l.id : `lib-${idx}`,
      name: typeof l.name === 'string' ? l.name : `Library ${idx + 1}`,
      root: typeof l.root === 'string' ? l.root : './libraries',
      readOnly: typeof l.readOnly === 'boolean' ? l.readOnly : true,
      mode: modeVal === 'reference' ? 'reference' : 'copy',
    };
  });

  const rawNodes = Array.isArray(src.renderNodes)
    ? src.renderNodes
    : Array.isArray(src.nodes)
      ? src.nodes
      : [];
  const nodes: RenderNodeConfig[] = rawNodes.map((item, idx) => {
    const n = item as Record<string, unknown>;
    const st = n.status;
    const tk = n.transportKind;
    const transportKind: SourceTransportKind =
      tk === 'local' || tk === 'http' || tk === 'mesh' || tk === 'handle' ? tk : 'http';
    return {
      id: typeof n.id === 'string' ? n.id : `node-${idx}`,
      name: typeof n.name === 'string' ? n.name : `Render node ${idx + 1}`,
      address: typeof n.address === 'string' ? n.address : '',
      transportKind,
      engines: Array.isArray(n.engines) ? n.engines.map(String) : [],
      concurrency: typeof n.concurrency === 'number' && n.concurrency > 0 ? n.concurrency : 1,
      gpuLabel: typeof n.gpuLabel === 'string' ? n.gpuLabel : '',
      status:
        st === 'online' || st === 'busy' || st === 'offline' || st === 'not_tested'
          ? st
          : 'not_tested',
      secretName: parseSecretName(
        typeof n.authSecretRef === 'string'
          ? n.authSecretRef
          : typeof n.secretName === 'string'
            ? n.secretName
            : undefined,
      ),
    };
  });

  const rawGates = Array.isArray(src.gates) ? src.gates : [];
  const gates: GateConfig[] = rawGates.map((item, idx) => {
    const g = item as Record<string, unknown>;
    return {
      id: typeof g.id === 'string' ? g.id : `gate-${idx}`,
      name: typeof g.name === 'string' ? g.name : `Gate ${idx + 1}`,
      stage: typeof g.stage === 'string' ? g.stage : 'pre-export',
      verdictWords: Array.isArray(g.verdictWords) ? g.verdictWords.map(String) : ['Pass', 'Fail'],
      blocks:
        g.blocks === 'queue' || g.blocks === 'export' || g.blocks === 'none' ? g.blocks : 'none',
    };
  });

  const rawDests = Array.isArray(src.destinations) ? src.destinations : [];
  const destinations: DestinationConfig[] =
    rawDests.length > 0
      ? rawDests.map((item, idx) => {
          const d = item as Record<string, unknown>;
          const framing: DestinationFraming =
            d.framing === 'crop' || d.framing === 'blurred-fill' || d.framing === 'letterbox'
              ? d.framing
              : d.blurredFill === true
                ? 'blurred-fill'
                : 'crop';
          const width = typeof d.width === 'number' && d.width > 0 ? d.width : 1920;
          const height = typeof d.height === 'number' && d.height > 0 ? d.height : 1080;
          const derivedAspect = deriveAspectRatioFromDimensions(width, height);
          const aspect =
            typeof d.aspectRatio === 'string'
              ? d.aspectRatio
              : typeof d.aspect === 'string'
                ? d.aspect
                : derivedAspect;
          const isTpl = Boolean(d.isTemplate ?? d.template ?? d.readOnly);
          const guidePasses = Array.isArray(d.guidePasses) ? d.guidePasses.map(String) : [];
          const revealFlags = Array.isArray(d.revealFlags)
            ? d.revealFlags.map(String)
            : d.includeReveal === true
              ? ['include-reveal']
              : [];
          const includeGuidePasses =
            typeof d.includeGuidePasses === 'boolean'
              ? d.includeGuidePasses
              : guidePasses.length > 0;
          const includeReveal =
            typeof d.includeReveal === 'boolean' ? d.includeReveal : revealFlags.length > 0;
          return {
            id: typeof d.id === 'string' ? d.id : `dest-${idx}`,
            name: typeof d.name === 'string' ? d.name : `Destination ${idx + 1}`,
            width,
            height,
            aspectRatio: derivedAspect || aspect,
            fps: d.fps === 24 || d.fps === 60 ? d.fps : 30,
            lufsTarget:
              typeof d.lufsTarget === 'number'
                ? d.lufsTarget
                : typeof d.targetLufs === 'number'
                  ? d.targetLufs
                  : -14,
            truePeakLimit:
              typeof d.truePeakLimit === 'number'
                ? d.truePeakLimit
                : typeof d.truePeakDbtp === 'number'
                  ? d.truePeakDbtp
                  : -1,
            framing,
            guidePasses,
            revealFlags,
            includeGuidePasses,
            includeReveal,
            safeAreaTemplate: normalizeSafeAreaOptionValue(
              typeof d.safeAreaTemplate === 'string' ? d.safeAreaTemplate : undefined,
              derivedAspect || aspect,
            ),
            scaleFilter: typeof d.scaleFilter === 'string' ? d.scaleFilter : undefined,
            writeFinishJson:
              typeof d.writeFinishJson === 'boolean' ? d.writeFinishJson : undefined,
            softSubtitles: typeof d.softSubtitles === 'boolean' ? d.softSubtitles : undefined,
            presetKey: typeof d.presetKey === 'string' ? d.presetKey : undefined,
            safeZone: d.safeZone,
            isTemplate: isTpl,
            readOnly: isTpl,
            ...(isTpl ? { _rawTemplate: { ...d } } : {}),
          };
        })
      : defaults.destinations;

  const rawDelivery = Array.isArray(src.deliveryTargets)
    ? src.deliveryTargets
    : Array.isArray(src.delivery)
      ? src.delivery
      : [];
  const delivery: DeliveryTargetConfig[] = rawDelivery.map((item, idx) => {
    const d = item as Record<string, unknown>;
    return {
      id: typeof d.id === 'string' ? d.id : `delivery-${idx}`,
      name: typeof d.name === 'string' ? d.name : `Target ${idx + 1}`,
      pluginCapability:
        typeof d.plugin === 'string'
          ? d.plugin
          : typeof d.pluginCapability === 'string'
            ? d.pluginCapability
            : '',
      verifyAudio: typeof d.verifyAudio === 'boolean' ? d.verifyAudio : true,
      verifyLoudness: typeof d.verifyLoudness === 'boolean' ? d.verifyLoudness : true,
      ready: typeof d.ready === 'boolean' ? d.ready : true,
      secretName: parseSecretName(
        typeof d.authSecretRef === 'string'
          ? d.authSecretRef
          : typeof d.secretName === 'string'
            ? d.secretName
            : undefined,
      ),
    };
  });

  const sequenceAdapters: SequenceImportAdapterConfig[] = [];
  const runFolderImporters: RunFolderImporterConfig[] = [];
  if (Array.isArray(src.importAdapters)) {
    src.importAdapters.forEach((item, idx) => {
      const a = item as Record<string, unknown>;
      if (a.kind === 'run-folder') {
        runFolderImporters.push({
          id: typeof a.id === 'string' ? a.id : `run-${idx}`,
          name: typeof a.name === 'string' ? a.name : `Run importer ${idx + 1}`,
          folderPattern: Array.isArray(a.patterns) && a.patterns[0] ? String(a.patterns[0]) : 'runs/*',
          manifestFile: typeof a.manifestFile === 'string' ? a.manifestFile : 'manifest.json',
          outputPattern: typeof a.outputPattern === 'string' ? a.outputPattern : '*.mp4',
          importReferences: typeof a.importReferences === 'boolean' ? a.importReferences : true,
        });
      } else {
        sequenceAdapters.push({
          id: typeof a.id === 'string' ? a.id : `seq-${idx}`,
          name: typeof a.name === 'string' ? a.name : `Sequence adapter ${idx + 1}`,
          patterns: Array.isArray(a.patterns) ? a.patterns.map(String) : ['frame_%04d.png'],
          passNames: Array.isArray(a.passNames) ? a.passNames.map(String) : [],
          numberingBase: a.numberingBase === 0 ? 0 : 1,
          cameraFile: typeof a.cameraFile === 'string' ? a.cameraFile : '',
          beatGridFile: typeof a.beatGridFile === 'string' ? a.beatGridFile : '',
        });
      }
    });
  } else if (src.import && typeof src.import === 'object') {
    const imp = src.import as Partial<ImportSettingsConfig>;
    if (Array.isArray(imp.sequenceAdapters)) sequenceAdapters.push(...imp.sequenceAdapters);
    if (Array.isArray(imp.runFolderImporters)) runFolderImporters.push(...imp.runFolderImporters);
  }

  return {
    project,
    libraries,
    nodes,
    gates,
    destinations,
    delivery,
    import: { sequenceAdapters, runFolderImporters },
  };
}

export function serializeSettingsToServerConfig(cfg: StudioSettingsConfig): Record<string, unknown> {
  return {
    schemaVersion: 'video-studio.config/1',
    project: {
      root: cfg.project.root || './projects',
      defaultFps: cfg.project.defaultFps,
      defaultDestination: cfg.project.defaultDestination,
      musicLockFileName: cfg.project.musicLockFile || 'music.lock',
      sequenceIndexBase: cfg.project.sequenceIndexBase ?? 1,
      keyframeIndexBase: cfg.project.keyframeIndexBase ?? 0,
    },
    libraries: cfg.libraries.map((lib) => ({
      id: lib.id,
      name: lib.name,
      root: lib.root,
      readOnly: lib.readOnly,
      importMode: lib.mode,
    })),
    renderNodes: cfg.nodes.map((node) => ({
      id: node.id,
      name: node.name,
      address: node.address || 'local',
      transportKind: node.transportKind ?? 'http',
      engines: node.engines,
      concurrency: node.concurrency,
      ...(node.gpuLabel ? { gpuLabel: node.gpuLabel } : {}),
      status: node.status ?? 'not_tested',
      ...(formatSecretRef(node.secretName)
        ? { authSecretRef: formatSecretRef(node.secretName) }
        : {}),
    })),
    gates: cfg.gates.map((gate) => ({
      id: gate.id,
      name: gate.name,
      stage: gate.stage,
      verdictWords: gate.verdictWords.length > 0 ? gate.verdictWords : ['Pass', 'Fail'],
      blocks: gate.blocks,
    })),
    destinations: cfg.destinations.map((dest) => {
      if ((dest.isTemplate || dest.readOnly) && dest._rawTemplate) {
        return dest._rawTemplate;
      }
      const derivedAspect = deriveAspectRatioFromDimensions(dest.width, dest.height);
      const includeGuidePasses =
        dest.includeGuidePasses !== undefined
          ? dest.includeGuidePasses
          : dest.guidePasses.length > 0;
      const includeReveal =
        dest.includeReveal !== undefined
          ? dest.includeReveal
          : dest.revealFlags.length > 0;
      return {
        id: dest.id,
        name: dest.name,
        aspect:
          derivedAspect === '16:9' ||
          derivedAspect === '9:16' ||
          derivedAspect === '4:5' ||
          derivedAspect === '1:1'
            ? derivedAspect
            : dest.aspectRatio || '16:9',
        width: dest.width,
        height: dest.height,
        fps: dest.fps,
        targetLufs: dest.lufsTarget,
        truePeakDbtp: dest.truePeakLimit,
        scaleFilter: dest.scaleFilter ?? 'lanczos',
        framing: dest.framing,
        blurredFill: dest.framing === 'blurred-fill',
        includeGuidePasses,
        guidePasses: includeGuidePasses
          ? dest.guidePasses.length > 0
            ? dest.guidePasses
            : ['guide-passes']
          : [],
        includeReveal,
        revealFlags: includeReveal
          ? dest.revealFlags.length > 0
            ? dest.revealFlags
            : ['include-reveal']
          : [],
        safeAreaTemplate: dest.safeAreaTemplate,
        ...(dest.safeZone !== undefined ? { safeZone: dest.safeZone } : {}),
        ...(dest.presetKey ? { presetKey: dest.presetKey } : {}),
        writeFinishJson: dest.writeFinishJson ?? false,
        softSubtitles: dest.softSubtitles ?? false,
        template: Boolean(dest.isTemplate || dest.readOnly),
      };
    }),
    deliveryTargets: cfg.delivery.map((target) => ({
      id: target.id,
      name: target.name,
      plugin: target.pluginCapability || 'media.publish',
      verifyAudio: target.verifyAudio,
      verifyLoudness: target.verifyLoudness,
      ...(formatSecretRef(target.secretName)
        ? { authSecretRef: formatSecretRef(target.secretName) }
        : {}),
    })),
    importAdapters: [
      ...cfg.import.sequenceAdapters.map((a) => ({
        id: a.id,
        name: a.name,
        kind: 'sequence' as const,
        patterns: a.patterns,
        passNames: a.passNames,
        numberingBase: a.numberingBase,
        ...(a.cameraFile ? { cameraFile: a.cameraFile } : {}),
        ...(a.beatGridFile ? { beatGridFile: a.beatGridFile } : {}),
      })),
      ...cfg.import.runFolderImporters.map((r) => ({
        id: r.id,
        name: r.name,
        kind: 'run-folder' as const,
        patterns: [r.folderPattern].filter(Boolean),
        passNames: [],
        numberingBase: 0,
      })),
    ],
  };
}

function escapeJsonPointer(segment: string): string {
  return segment.replace(/~/g, '~0').replace(/\//g, '~1');
}

/**
 * Validates an engine adapter manifest and emits RFC 6901 JSON-pointer errors.
 */
export function validateEngineManifest(raw: unknown): EngineValidationResult {
  const errors: EngineValidationIssue[] = [];

  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      valid: false,
      summary: 'Engine manifest must be a JSON object.',
      errors: [{ pointer: '/', message: 'Expected an object at root.' }],
    };
  }

  const m = raw as Record<string, unknown>;

  if (typeof m.id !== 'string' || !m.id.trim()) {
    errors.push({ pointer: '/id', message: 'Required non-empty string identifier.' });
  }
  if (typeof m.name !== 'string' || !m.name.trim()) {
    errors.push({ pointer: '/name', message: 'Required non-empty display name.' });
  }
  const transportObj =
    m.transport && typeof m.transport === 'object' && !Array.isArray(m.transport)
      ? (m.transport as Record<string, unknown>)
      : null;
  const effectiveAdapterType =
    (typeof m.adapterType === 'string' && m.adapterType.trim()) ||
    (transportObj && typeof transportObj.kind === 'string' && transportObj.kind.trim()) ||
    (transportObj && typeof transportObj.type === 'string' && transportObj.type.trim()) ||
    '';
  if (!effectiveAdapterType) {
    errors.push({ pointer: '/adapterType', message: 'Required adapter type or transport kind.' });
  }
  if (typeof m.version !== 'string' || !m.version.trim()) {
    errors.push({ pointer: '/version', message: 'Required semantic version string.' });
  }

  if (m.structureKinds !== undefined) {
    if (!Array.isArray(m.structureKinds)) {
      errors.push({ pointer: '/structureKinds', message: 'Expected an array of structure kind strings.' });
    } else {
      m.structureKinds.forEach((sk, idx) => {
        if (typeof sk !== 'string' || !sk.trim()) {
          errors.push({
            pointer: `/structureKinds/${idx}`,
            message: 'Structure kind must be a non-empty string.',
          });
        }
      });
    }
  }

  if (m.inputs !== undefined) {
    if (!Array.isArray(m.inputs)) {
      errors.push({ pointer: '/inputs', message: 'Expected an array of input slots.' });
    } else {
      m.inputs.forEach((slot, idx) => {
        if (!slot || typeof slot !== 'object' || Array.isArray(slot)) {
          errors.push({ pointer: `/inputs/${idx}`, message: 'Input slot must be an object.' });
          return;
        }
        const s = slot as Record<string, unknown>;
        if (typeof s.id !== 'string' || !s.id.trim()) {
          errors.push({ pointer: `/inputs/${idx}/id`, message: 'Input slot requires an id.' });
        }
        if (typeof s.kind !== 'string' || !s.kind.trim()) {
          errors.push({ pointer: `/inputs/${idx}/kind`, message: 'Input slot requires a kind.' });
        }
      });
    }
  }

  if (m.promptBlocks !== undefined) {
    if (!Array.isArray(m.promptBlocks)) {
      errors.push({ pointer: '/promptBlocks', message: 'Expected an array of prompt blocks.' });
    } else {
      m.promptBlocks.forEach((block, idx) => {
        if (!block || typeof block !== 'object' || Array.isArray(block)) {
          errors.push({ pointer: `/promptBlocks/${idx}`, message: 'Prompt block must be an object.' });
          return;
        }
        const b = block as Record<string, unknown>;
        if (typeof b.id !== 'string' || !b.id.trim()) {
          errors.push({ pointer: `/promptBlocks/${idx}/id`, message: 'Prompt block requires an id.' });
        }
      });
    }
  }

  if (m.params !== undefined) {
    if (!m.params || typeof m.params !== 'object' || Array.isArray(m.params)) {
      errors.push({ pointer: '/params', message: 'Expected a parameter map object.' });
    } else {
      const validTypes = new Set(['integer', 'number', 'string', 'boolean', 'enum']);
      for (const [key, def] of Object.entries(m.params as Record<string, unknown>)) {
        const ptr = `/params/${escapeJsonPointer(key)}`;
        if (!def || typeof def !== 'object' || Array.isArray(def)) {
          errors.push({ pointer: ptr, message: 'Parameter definition must be an object.' });
          continue;
        }
        const d = def as Record<string, unknown>;
        if (typeof d.type !== 'string' || !validTypes.has(d.type)) {
          errors.push({
            pointer: `${ptr}/type`,
            message: 'Parameter type must be integer, number, string, boolean, or enum.',
          });
        }
        if (typeof d.min === 'number' && typeof d.max === 'number' && d.min > d.max) {
          errors.push({
            pointer: `${ptr}/max`,
            message: 'Maximum value must be greater than or equal to minimum value.',
          });
        }
        if (d.type === 'integer') {
          if (typeof d.min === 'number' && !Number.isInteger(d.min)) {
            errors.push({ pointer: `${ptr}/min`, message: 'Integer parameter min must be an integer.' });
          }
          if (typeof d.max === 'number' && !Number.isInteger(d.max)) {
            errors.push({ pointer: `${ptr}/max`, message: 'Integer parameter max must be an integer.' });
          }
        }
        if (d.type === 'enum' && (!Array.isArray(d.options) || d.options.length === 0)) {
          errors.push({
            pointer: `${ptr}/options`,
            message: 'Enum parameter requires a non-empty options array.',
          });
        }
      }
    }
  }

  if (m.parameters !== undefined) {
    if (!Array.isArray(m.parameters)) {
      errors.push({ pointer: '/parameters', message: 'Expected an array of parameter definitions.' });
    } else {
      const validTypes = new Set(['integer', 'number', 'string', 'boolean', 'enum']);
      m.parameters.forEach((def, idx) => {
        const ptr = `/parameters/${idx}`;
        if (!def || typeof def !== 'object' || Array.isArray(def)) {
          errors.push({ pointer: ptr, message: 'Parameter definition must be an object.' });
          return;
        }
        const d = def as Record<string, unknown>;
        if (typeof d.id !== 'string' || !d.id.trim()) {
          errors.push({ pointer: `${ptr}/id`, message: 'Parameter requires an id.' });
        }
        if (typeof d.type !== 'string' || !validTypes.has(d.type)) {
          errors.push({
            pointer: `${ptr}/type`,
            message: 'Parameter type must be integer, number, string, boolean, or enum.',
          });
        }
        if (typeof d.min === 'number' && typeof d.max === 'number' && d.min > d.max) {
          errors.push({
            pointer: `${ptr}/max`,
            message: 'Maximum value must be greater than or equal to minimum value.',
          });
        }
        if (d.type === 'integer') {
          if (typeof d.min === 'number' && !Number.isInteger(d.min)) {
            errors.push({ pointer: `${ptr}/min`, message: 'Integer parameter min must be an integer.' });
          }
          if (typeof d.max === 'number' && !Number.isInteger(d.max)) {
            errors.push({ pointer: `${ptr}/max`, message: 'Integer parameter max must be an integer.' });
          }
        }
      });
    }
  }

  if (m.outputs === undefined || m.outputs === null) {
    errors.push({ pointer: '/outputs', message: 'At least one declared output is required.' });
  } else if (Array.isArray(m.outputs)) {
    if (m.outputs.length === 0) {
      errors.push({ pointer: '/outputs', message: 'At least one declared output is required.' });
    } else {
      m.outputs.forEach((out, idx) => {
        if (!out || typeof out !== 'object' || Array.isArray(out)) {
          errors.push({ pointer: `/outputs/${idx}`, message: 'Output entry must be an object.' });
          return;
        }
        const o = out as Record<string, unknown>;
        if (typeof o.id !== 'string' || !o.id.trim()) {
          errors.push({ pointer: `/outputs/${idx}/id`, message: 'Output requires an id.' });
        }
        if (typeof o.kind !== 'string' || !o.kind.trim()) {
          errors.push({ pointer: `/outputs/${idx}/kind`, message: 'Output requires a kind.' });
        }
      });
    }
  } else if (typeof m.outputs === 'object') {
    const o = m.outputs as Record<string, unknown>;
    if (typeof o.kind !== 'string' || !o.kind.trim()) {
      errors.push({ pointer: '/outputs/kind', message: 'Output requires a kind.' });
    }
  } else {
    errors.push({ pointer: '/outputs', message: 'Outputs must be an object or array.' });
  }

  if (!m.transport || typeof m.transport !== 'object' || Array.isArray(m.transport)) {
    errors.push({ pointer: '/transport', message: 'Transport object is required.' });
  } else {
    const t = m.transport as Record<string, unknown>;
    const hasType = typeof t.type === 'string' && t.type.trim().length > 0;
    const hasKind = typeof t.kind === 'string' && t.kind.trim().length > 0;
    if (!hasType && !hasKind) {
      errors.push({ pointer: '/transport/type', message: 'Transport type or kind is required.' });
    }
  }

  if (errors.length === 0) {
    return {
      valid: true,
      summary: 'Engine manifest is valid.',
      errors: [],
    };
  }

  return {
    valid: false,
    summary:
      errors.length === 1
        ? 'Engine manifest has 1 validation issue.'
        : `Engine manifest has ${errors.length} validation issues.`,
    errors,
  };
}

/**
 * Returns ONLY capabilities explicitly declared as supported (true) on the manifest.
 * Undeclared or false capabilities (e.g., no ETA, no cancel) are strictly omitted.
 */
export function getDeclaredEngineCapabilities(
  manifest: EngineManifest,
): Array<{ key: string; label: string }> {
  if (!manifest.capabilities) return [];
  const declared: Array<{ key: string; label: string }> = [];
  for (const [key, enabled] of Object.entries(manifest.capabilities)) {
    if (enabled === true) {
      declared.push({
        key,
        label: CAPABILITY_LABELS[key] ?? key.replace(/([A-Z])/g, ' $1').trim(),
      });
    }
  }
  return declared;
}

export function formatEngineParamMeta(param: EngineParamDef): string {
  const parts: string[] = [param.type];
  if (typeof param.min === 'number' && typeof param.max === 'number') {
    const unitSuffix = param.unit ? ` ${param.unit}` : '';
    parts.push(`${param.min}–${param.max}${unitSuffix}`);
  } else if (param.unit) {
    parts.push(param.unit);
  }
  if (typeof param.step === 'number') {
    parts.push(`step ${param.step}`);
  }
  if (param.options && param.options.length > 0) {
    parts.push(param.options.join(', '));
  }
  if (param.default !== undefined) {
    const unitSuffix =
      param.unit && typeof param.min !== 'number' ? ` ${param.unit}` : '';
    parts.push(`default ${String(param.default)}${unitSuffix}`);
  }
  return parts.join(' · ');
}

// ============================================================================
// Default Neutral Config (Zero Machine/Model/Agent/Host Names)
// ============================================================================

export function createDefaultStudioConfig(): StudioSettingsConfig {
  return {
    project: {
      root: './projects',
      defaultFps: 30,
      defaultDestination: 'dest-16x9-master',
      musicLockFile: 'music-lock.json',
    },
    libraries: [],
    nodes: [],
    gates: [],
    destinations: [
      {
        id: 'dest-16x9-master',
        name: '16:9 Master',
        width: 1920,
        height: 1080,
        aspectRatio: '16:9',
        fps: 30,
        lufsTarget: -14,
        truePeakLimit: -1.0,
        framing: 'crop',
        guidePasses: ['title-safe', 'action-safe'],
        revealFlags: [],
        safeAreaTemplate: 'standard-16x9',
        isTemplate: true,
        readOnly: true,
      },
      {
        id: 'dest-9x16-vertical',
        name: '9:16 Vertical',
        width: 1080,
        height: 1920,
        aspectRatio: '9:16',
        fps: 30,
        lufsTarget: -14,
        truePeakLimit: -1.0,
        framing: 'crop',
        guidePasses: ['vertical-safe'],
        revealFlags: [],
        safeAreaTemplate: 'vertical-9x16',
        isTemplate: true,
        readOnly: true,
      },
      {
        id: 'dest-4x5-feed',
        name: '4:5 Feed',
        width: 1080,
        height: 1350,
        aspectRatio: '4:5',
        fps: 30,
        lufsTarget: -14,
        truePeakLimit: -1.0,
        framing: 'letterbox',
        guidePasses: ['feed-safe'],
        revealFlags: [],
        safeAreaTemplate: 'feed-4x5',
        isTemplate: true,
        readOnly: true,
      },
    ],
    delivery: [],
    import: {
      sequenceAdapters: [],
      runFolderImporters: [],
    },
  };
}

function normalizeEngineEntry(item: EngineManifest | EngineEntry): EngineEntry {
  if ('manifest' in item && item.manifest) {
    return {
      manifest: item.manifest,
      validation: item.validation ?? validateEngineManifest(item.manifest),
      recipes: item.recipes ?? item.manifest.recipes ?? [],
    };
  }
  const manifest = item as EngineManifest;
  return {
    manifest,
    validation: validateEngineManifest(manifest),
    recipes: manifest.recipes ?? [],
  };
}

function splitCsv(value: string): string[] {
  return value
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function makeLocalId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

// ============================================================================
// Reusable Subcomponents (Secret Reference Row & Engine Manifest Detail)
// ============================================================================

export interface SecretReferenceRowProps {
  secretName: string;
}

export const SecretReferenceRow: React.FC<SecretReferenceRowProps> = ({ secretName }) => {
  const [requested, setRequested] = useState(false);

  const handleRequestSecret = () => {
    window.domios?.action?.('request_secret', { name: secretName });
    setRequested(true);
  };

  return (
    <div className="vs-settings-secret-row" data-testid={`secret-ref-${secretName}`}>
      <span className="vs-settings-secret-text">
        <IconKey size={14} stroke={1.75} />
        <span>
          Uses secret <span className="vs-settings-mono">{secretName}</span>
        </span>
      </span>
      <button type="button" className="vs-btn" onClick={handleRequestSecret}>
        {requested ? 'Requested' : 'Request secret'}
      </button>
    </div>
  );
};

export interface EngineManifestDetailProps {
  manifest: EngineManifest;
  validation?: EngineValidationResult;
  validating?: boolean;
  onValidate?: () => void;
  recipes?: readonly EngineRecipe[];
  onDuplicateRecipe?: (recipe: EngineRecipe) => void;
  onRenameRecipe?: (recipeId: string, newName: string) => void;
}

export const EngineManifestDetail: React.FC<EngineManifestDetailProps> = ({
  manifest,
  validation,
  validating = false,
  onValidate,
  recipes = [],
  onDuplicateRecipe,
  onRenameRecipe,
}) => {
  const [renamingRecipeId, setRenamingRecipeId] = useState<string | null>(null);
  const [draftRecipeName, setDraftRecipeName] = useState('');

  const effectiveValidation = validation ?? validateEngineManifest(manifest);
  const declaredCapabilities = useMemo(
    () => getDeclaredEngineCapabilities(manifest),
    [manifest],
  );
  const paramEntries = useMemo(() => getManifestParamsEntries(manifest), [manifest]);
  const structureKinds = manifest.structureKinds ?? [];
  const inputSlots = manifest.inputs ?? [];
  const promptBlocks = manifest.promptBlocks ?? [];
  const outputs = useMemo(() => getManifestOutputs(manifest), [manifest]);
  const secretName = parseSecretName(
    manifest.secretName ?? manifest.transport?.secretName ?? manifest.transport?.authSecretRef,
  );
  const adapterTypeLabel = getManifestAdapterType(manifest);

  return (
    <div className="vs-settings-card" data-testid={`engine-detail-${manifest.id}`}>
      <div className="vs-settings-card-head">
        <div>
          <h3 className="vs-settings-card-title">{manifest.name || manifest.id}</h3>
          {(() => {
            const metaLine = [adapterTypeLabel, manifest.version?.trim()]
              .filter(Boolean)
              .join(' · ');
            return metaLine ? (
              <div className="vs-settings-row-meta vs-settings-mono">{metaLine}</div>
            ) : null;
          })()}
        </div>
        <div className="vs-settings-section-actions">
          <span className="vs-settings-status" data-testid="engine-validity-status">
            <span
              className={`vs-settings-dot ${effectiveValidation.valid ? 'is-ok' : 'is-err'}`}
              aria-hidden="true"
            />
            <span>{effectiveValidation.valid ? 'Valid' : 'Invalid'}</span>
          </span>
          {onValidate && (
            <button
              type="button"
              className="vs-btn"
              disabled={validating}
              onClick={onValidate}
            >
              {validating ? 'Validating...' : 'Validate'}
            </button>
          )}
        </div>
      </div>

      {!effectiveValidation.valid && (
        <div className="vs-settings-inline-result" role="alert" data-testid="engine-validation-error">
          <p>{effectiveValidation.summary}</p>
          {effectiveValidation.errors.length > 0 && (
            <details className="vs-settings-details">
              <summary>Details</summary>
              <ul className="vs-settings-pointer-list">
                {effectiveValidation.errors.map((issue, idx) => (
                  <li key={`${issue.pointer}-${idx}`} className="vs-settings-pointer-item">
                    <span className="vs-settings-pointer-path">{issue.pointer}</span>
                    <span className="vs-settings-pointer-msg">{issue.message}</span>
                  </li>
                ))}
              </ul>
            </details>
          )}
        </div>
      )}

      {secretName && <SecretReferenceRow secretName={secretName} />}

      {/* Declared Structure Kinds */}
      {structureKinds.length > 0 && (
        <div className="vs-settings-subsection" data-testid="engine-structure-kinds">
          <h4 className="vs-settings-subhead">Structure kinds</h4>
          <div className="vs-settings-kv-list">
            {structureKinds.map((kind) => (
              <div key={kind} className="vs-settings-kv-row" data-structure-kind={kind}>
                <span className="vs-settings-kv-key">{humanizeManifestKey(kind)}</span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Declared Inputs / Slots */}
      {inputSlots.length > 0 && (
        <div className="vs-settings-subsection" data-testid="engine-inputs">
          <h4 className="vs-settings-subhead">Inputs</h4>
          <div className="vs-settings-kv-list">
            {inputSlots.map((slot, idx) => {
              const resolvedLabel =
                slot.label?.trim() ||
                slot.name?.trim() ||
                (typeof slot.id === 'string' && slot.id.trim()
                  ? humanizeManifestKey(slot.id)
                  : '');
              const isUnnamed = !resolvedLabel;
              const displayLabel = isUnnamed
                ? inputSlots.length === 1
                  ? 'Unnamed input'
                  : `Input ${idx + 1}`
                : resolvedLabel;
              return (
                <div
                  key={slot.id || `input-${idx}`}
                  className="vs-settings-kv-row"
                  data-slot-kind={slot.kind}
                >
                  <span
                    className={
                      isUnnamed ? 'vs-settings-kv-key vs-settings-muted' : 'vs-settings-kv-key'
                    }
                  >
                    {displayLabel}
                  </span>
                  <span className="vs-settings-kv-val">
                    <span>{slot.kind ? humanizeManifestKey(slot.kind) : 'Unknown'}</span>
                    {slot.required ? ' · Required' : ' · Optional'}
                    {slot.multiple || slot.cardinality === 'multiple' ? ' · Multiple' : ''}
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Declared Prompt Blocks */}
      {promptBlocks.length > 0 && (
        <div className="vs-settings-subsection" data-testid="engine-prompt-blocks">
          <h4 className="vs-settings-subhead">Prompt blocks</h4>
          <div className="vs-settings-kv-list">
            {promptBlocks.map((block) => (
              <div key={block.id} className="vs-settings-kv-row">
                <span className="vs-settings-kv-key">
                  {block.label || humanizeManifestKey(block.id)}
                </span>
                <span className="vs-settings-kv-val">
                  {humanizeManifestKey(block.role || block.id)}
                  {block.required ? ' · Required' : ''}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Declared Parameters */}
      {paramEntries.length > 0 && (
        <div className="vs-settings-subsection" data-testid="engine-params">
          <h4 className="vs-settings-subhead">Parameters</h4>
          <div className="vs-settings-kv-list">
            {paramEntries.map(([key, param]) => (
              <div key={key} className="vs-settings-kv-row" data-param-id={key}>
                <span className="vs-settings-kv-key">
                  {param.label || humanizeManifestKey(key)}
                </span>
                <span className="vs-settings-kv-val vs-settings-mono">
                  {formatEngineParamMeta(param)}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Declared Outputs */}
      {outputs.length > 0 && (
        <div className="vs-settings-subsection" data-testid="engine-outputs">
          <h4 className="vs-settings-subhead">Outputs</h4>
          <div className="vs-settings-kv-list">
            {outputs.map((out, idx) => (
              <div key={out.id ?? `${out.kind}-${idx}`} className="vs-settings-kv-row">
                <span className="vs-settings-kv-key">
                  {out.label || humanizeManifestKey(out.id || out.kind)}
                </span>
                <span className="vs-settings-kv-val">
                  <span>{humanizeManifestKey(out.kind)}</span>
                  {out.format
                    ? ` · ${out.format}`
                    : out.mimeTypes && out.mimeTypes.length > 0
                      ? ` · ${out.mimeTypes.join(', ')}`
                      : ''}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Declared Transport */}
      {manifest.transport && (
        <div className="vs-settings-subsection" data-testid="engine-transport">
          <h4 className="vs-settings-subhead">Transport</h4>
          <div className="vs-settings-kv-list">
            <div className="vs-settings-kv-row">
              <span className="vs-settings-kv-key">Protocol</span>
              <span className="vs-settings-kv-val vs-settings-mono">
                {manifest.transport.type || manifest.transport.kind || 'custom'}
              </span>
            </div>
            {(manifest.transport.endpoint || manifest.transport.submitPath) && (
              <div className="vs-settings-kv-row">
                <span className="vs-settings-kv-key">Endpoint</span>
                <span className="vs-settings-kv-val vs-settings-mono">
                  {manifest.transport.endpoint || manifest.transport.submitPath}
                </span>
              </div>
            )}
            {typeof manifest.transport.timeoutSec === 'number' && (
              <div className="vs-settings-kv-row">
                <span className="vs-settings-kv-key">Timeout</span>
                <span className="vs-settings-kv-val vs-settings-mono">
                  {manifest.transport.timeoutSec} s
                </span>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Declared Capabilities Only (undeclared/false capabilities strictly hidden) */}
      {declaredCapabilities.length > 0 && (
        <div className="vs-settings-subsection" data-testid="engine-capabilities">
          <h4 className="vs-settings-subhead">Capabilities</h4>
          <div className="vs-settings-kv-list">
            {declaredCapabilities.map((cap) => (
              <div
                key={cap.key}
                className="vs-settings-kv-row"
                data-capability={cap.key}
              >
                <span className="vs-settings-kv-key">{cap.label}</span>
                <span className="vs-settings-status">
                  <span className="vs-settings-dot is-ok" aria-hidden="true" />
                  <span>Supported</span>
                </span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Recipes Sub-List per Engine */}
      <div className="vs-settings-subsection" data-testid="engine-recipes">
        <h4 className="vs-settings-subhead">Recipes</h4>
        {recipes.length === 0 ? (
          <div className="vs-settings-muted">No recipes saved for this engine yet.</div>
        ) : (
          <div className="vs-settings-kv-list">
            {recipes.map((recipe) => {
              const isRenaming = renamingRecipeId === recipe.id;
              return (
                <div key={recipe.id} className="vs-settings-recipe-row">
                  {isRenaming ? (
                    <form
                      style={{ display: 'flex', alignItems: 'center', gap: 6, flex: 1 }}
                      onSubmit={(e) => {
                        e.preventDefault();
                        const trimmed = draftRecipeName.trim();
                        if (trimmed && onRenameRecipe) {
                          onRenameRecipe(recipe.id, trimmed);
                        }
                        setRenamingRecipeId(null);
                      }}
                    >
                      <input
                        type="text"
                        aria-label={`Rename recipe ${recipe.name}`}
                        className="vs-input"
                        value={draftRecipeName}
                        onChange={(e) => setDraftRecipeName(e.target.value)}
                      />
                      <button type="submit" className="vs-btn">
                        <IconCheck size={14} stroke={1.75} />
                        Save
                      </button>
                      <button
                        type="button"
                        className="vs-btn vs-btn-ghost"
                        onClick={() => setRenamingRecipeId(null)}
                      >
                        Cancel
                      </button>
                    </form>
                  ) : (
                    <>
                      <span className="vs-settings-kv-key">{recipe.name}</span>
                      <div className="vs-settings-recipe-actions">
                        {onRenameRecipe && (
                          <button
                            type="button"
                            className="vs-btn vs-btn-ghost"
                            onClick={() => {
                              setRenamingRecipeId(recipe.id);
                              setDraftRecipeName(recipe.name);
                            }}
                          >
                            <IconPencil size={13} stroke={1.75} />
                            Rename
                          </button>
                        )}
                        {onDuplicateRecipe && (
                          <button
                            type="button"
                            className="vs-btn vs-btn-ghost"
                            onClick={() => onDuplicateRecipe(recipe)}
                          >
                            <IconCopy size={13} stroke={1.75} />
                            Duplicate
                          </button>
                        )}
                      </div>
                    </>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
};

// ============================================================================
// Navigation Definition (All 8 Sections)
// ============================================================================

const SETTINGS_NAV_ITEMS: ReadonlyArray<{
  id: SettingsSectionId;
  label: string;
  icon: React.ReactNode;
}> = [
  { id: 'project', label: 'Project', icon: <IconFolder size={15} stroke={1.75} /> },
  { id: 'libraries', label: 'Libraries', icon: <IconCopy size={15} stroke={1.75} /> },
  { id: 'nodes', label: 'Render nodes', icon: <IconServer size={15} stroke={1.75} /> },
  { id: 'engines', label: 'Engines', icon: <IconCpu size={15} stroke={1.75} /> },
  { id: 'gates', label: 'Gates', icon: <IconShieldCheck size={15} stroke={1.75} /> },
  { id: 'destinations', label: 'Destinations', icon: <IconTarget size={15} stroke={1.75} /> },
  { id: 'delivery', label: 'Delivery', icon: <IconSend size={15} stroke={1.75} /> },
  { id: 'import', label: 'Import', icon: <IconDownload size={15} stroke={1.75} /> },
];

const SAMPLE_ENGINE_TEMPLATE = JSON.stringify(
  {
    id: 'example-adapter',
    name: 'Example adapter',
    adapterType: 'http-json',
    version: '1.0.0',
    inputs: [{ id: 'source', label: 'Source media', kind: 'image', required: true }],
    promptBlocks: [{ id: 'primary', label: 'Prompt', role: 'positive', required: true }],
    params: {
      steps: { label: 'Steps', type: 'integer', min: 1, max: 60, default: 20, unit: 'steps' },
    },
    outputs: [{ id: 'result', kind: 'video', format: 'mp4' }],
    transport: { type: 'http-json', timeoutSec: 120 },
    capabilities: { progress: true },
  },
  null,
  2,
);

function renderNodeStatusBadge(status?: RenderNodeStatus) {
  switch (status) {
    case 'online':
      return (
        <span className="vs-settings-status">
          <span className="vs-settings-dot is-ok" aria-hidden="true" />
          <span>Online</span>
        </span>
      );
    case 'busy':
      return (
        <span className="vs-settings-status">
          <span className="vs-settings-dot is-warn" aria-hidden="true" />
          <span>Busy</span>
        </span>
      );
    case 'offline':
      return (
        <span className="vs-settings-status vs-settings-status-muted">
          <span className="vs-settings-dot" aria-hidden="true" />
          <span>Offline</span>
        </span>
      );
    default:
      return (
        <span className="vs-settings-status vs-settings-status-muted">
          <span className="vs-settings-dot" aria-hidden="true" />
          <span>Not tested</span>
        </span>
      );
  }
}

// ============================================================================
// Main SettingsView Component
// ============================================================================

export const SettingsView: React.FC<SettingsViewProps> = ({
  onClose,
  initialSection = 'project',
  initialConfig,
  initialEngines,
  fetchImpl,
  onConfigSaved,
  className,
}) => {
  const fetcher = fetchImpl ?? (typeof fetch !== 'undefined' ? fetch : undefined);

  const [section, setSection] = useState<SettingsSectionId>(initialSection);
  const [config, setConfig] = useState<StudioSettingsConfig>(
    () => initialConfig ?? createDefaultStudioConfig(),
  );
  const [engines, setEngines] = useState<EngineEntry[]>(() =>
    initialEngines ? initialEngines.map(normalizeEngineEntry) : [],
  );

  // Selected row ids per list/detail section
  const [selectedLibraryId, setSelectedLibraryId] = useState<string | null>(
    () => initialConfig?.libraries[0]?.id ?? null,
  );
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(
    () => initialConfig?.nodes[0]?.id ?? null,
  );
  const [selectedEngineId, setSelectedEngineId] = useState<string | null>(
    () => (initialEngines && initialEngines[0] ? normalizeEngineEntry(initialEngines[0]).manifest.id : null),
  );
  const [selectedGateId, setSelectedGateId] = useState<string | null>(
    () => initialConfig?.gates[0]?.id ?? null,
  );
  const [selectedDestinationId, setSelectedDestinationId] = useState<string | null>(
    () => (initialConfig ?? createDefaultStudioConfig()).destinations[0]?.id ?? null,
  );
  const [selectedDeliveryId, setSelectedDeliveryId] = useState<string | null>(
    () => initialConfig?.delivery[0]?.id ?? null,
  );
  const [selectedSeqAdapterId, setSelectedSeqAdapterId] = useState<string | null>(
    () => initialConfig?.import.sequenceAdapters[0]?.id ?? null,
  );
  const [selectedRunImporterId, setSelectedRunImporterId] = useState<string | null>(
    () => initialConfig?.import.runFolderImporters[0]?.id ?? null,
  );

  // Async states
  const [loading, setLoading] = useState(!initialConfig && !initialEngines);
  const [saveStatus, setSaveStatus] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');
  const [saveError, setSaveError] = useState<string | null>(null);
  const [testingNodeId, setTestingNodeId] = useState<string | null>(null);
  const [validatingEngineId, setValidatingEngineId] = useState<string | null>(null);

  // Add Engine manifest JSON editor state
  const [showAddEngine, setShowAddEngine] = useState(false);
  const [engineJsonDraft, setEngineJsonDraft] = useState(SAMPLE_ENGINE_TEMPLATE);
  const [addEngineValidation, setAddEngineValidation] = useState<EngineValidationResult | null>(null);

  // Load config & engines from relative ./api/config and ./api/engines
  useEffect(() => {
    if (!fetcher || (initialConfig && initialEngines)) {
      setLoading(false);
      return;
    }
    let cancelled = false;

    const loadAll = async () => {
      setLoading(true);
      try {
        const [configRes, enginesRes] = await Promise.all([
          initialConfig ? Promise.resolve(null) : fetcher('./api/config').catch(() => null),
          initialEngines ? Promise.resolve(null) : fetcher('./api/engines').catch(() => null),
        ]);

        if (!cancelled && configRes && configRes.ok) {
          const raw = (await configRes.json()) as Record<string, unknown>;
          const merged = normalizeServerConfigToSettings(raw);
          setConfig(merged);
          setSelectedLibraryId((cur) => cur ?? merged.libraries[0]?.id ?? null);
          setSelectedNodeId((cur) => cur ?? merged.nodes[0]?.id ?? null);
          setSelectedGateId((cur) => cur ?? merged.gates[0]?.id ?? null);
          setSelectedDestinationId((cur) => cur ?? merged.destinations[0]?.id ?? null);
          setSelectedDeliveryId((cur) => cur ?? merged.delivery[0]?.id ?? null);
          setSelectedSeqAdapterId((cur) => cur ?? merged.import.sequenceAdapters[0]?.id ?? null);
          setSelectedRunImporterId((cur) => cur ?? merged.import.runFolderImporters[0]?.id ?? null);
        }

        if (!cancelled && enginesRes && enginesRes.ok) {
          const raw = (await enginesRes.json()) as Record<string, unknown>;
          const list = Array.isArray(raw.engines)
            ? raw.engines
            : Array.isArray(raw)
              ? raw
              : [];
          const normalized = (list as Array<EngineManifest | EngineEntry>).map(normalizeEngineEntry);
          setEngines(normalized);
          setSelectedEngineId((cur) => cur ?? normalized[0]?.manifest.id ?? null);
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    void loadAll();
    return () => {
      cancelled = true;
    };
  }, [fetcher, initialConfig, initialEngines]);

  // Fetch recipes for selected engine when switching engine
  useEffect(() => {
    if (!fetcher || !selectedEngineId || initialEngines) return;
    let cancelled = false;
    const loadRecipes = async () => {
      try {
        const res = await fetcher(
          `./api/engines/${encodeURIComponent(selectedEngineId)}/recipes`,
        );
        if (!res.ok || cancelled) return;
        const raw = (await res.json()) as Record<string, unknown>;
        const list = Array.isArray(raw.recipes)
          ? (raw.recipes as EngineRecipe[])
          : Array.isArray(raw)
            ? (raw as EngineRecipe[])
            : null;
        if (list && !cancelled) {
          setEngines((prev) =>
            prev.map((entry) =>
              entry.manifest.id === selectedEngineId
                ? { ...entry, recipes: list }
                : entry,
            ),
          );
        }
      } catch {
        // Keep existing recipes if offline
      }
    };
    void loadRecipes();
    return () => {
      cancelled = true;
    };
  }, [fetcher, selectedEngineId, initialEngines]);

  // Esc closes nested add-engine drawer first, then closes Settings view
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        if (showAddEngine) {
          setShowAddEngine(false);
          setAddEngineValidation(null);
        } else {
          onClose();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose, showAddEngine]);

  const persistConfig = useCallback(
    async (nextConfig: StudioSettingsConfig) => {
      setConfig(nextConfig);
      if (!fetcher) {
        setSaveStatus('saved');
        onConfigSaved?.(nextConfig);
        return;
      }
      setSaveStatus('saving');
      setSaveError(null);
      try {
        const res = await fetcher('./api/config', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(serializeSettingsToServerConfig(nextConfig)),
        });
        if (!res.ok) {
          const text = await res.text().catch(() => `HTTP ${res.status}`);
          setSaveStatus('error');
          setSaveError(text || `HTTP ${res.status}`);
          return;
        }
        setSaveStatus('saved');
        onConfigSaved?.(nextConfig);
      } catch (err) {
        setSaveStatus('error');
        setSaveError(err instanceof Error ? err.message : 'Network error');
      }
    },
    [fetcher, onConfigSaved],
  );

  // --- Section Updaters ---

  const updateProject = (patch: Partial<ProjectSettingsConfig>) => {
    void persistConfig({
      ...config,
      project: { ...config.project, ...patch },
    });
  };

  const addLibrary = () => {
    const next: LibrarySettingsItem = {
      id: makeLocalId('lib'),
      name: `Library ${config.libraries.length + 1}`,
      root: './libraries/media',
      readOnly: true, // Read-only default on
      mode: 'copy',
    };
    setSelectedLibraryId(next.id);
    void persistConfig({ ...config, libraries: [...config.libraries, next] });
  };

  const updateLibrary = (id: string, patch: Partial<LibrarySettingsItem>) => {
    void persistConfig({
      ...config,
      libraries: config.libraries.map((lib) => (lib.id === id ? { ...lib, ...patch } : lib)),
    });
  };

  const deleteLibrary = (id: string) => {
    const next = config.libraries.filter((lib) => lib.id !== id);
    setSelectedLibraryId(next[0]?.id ?? null);
    void persistConfig({ ...config, libraries: next });
  };

  const addRenderNode = () => {
    const next: RenderNodeConfig = {
      id: makeLocalId('node'),
      name: `Render node ${config.nodes.length + 1}`,
      address: '',
      transportKind: 'http',
      engines: [],
      concurrency: 1,
      gpuLabel: '',
      status: 'not_tested',
    };
    setSelectedNodeId(next.id);
    void persistConfig({ ...config, nodes: [...config.nodes, next] });
  };

  const updateRenderNode = (id: string, patch: Partial<RenderNodeConfig>) => {
    void persistConfig({
      ...config,
      nodes: config.nodes.map((node) => (node.id === id ? { ...node, ...patch } : node)),
    });
  };

  const deleteRenderNode = (id: string) => {
    const next = config.nodes.filter((node) => node.id !== id);
    setSelectedNodeId(next[0]?.id ?? null);
    void persistConfig({ ...config, nodes: next });
  };

  const handleTestNodeConnection = async (node: RenderNodeConfig) => {
    setTestingNodeId(node.id);
    try {
      if (!fetcher) {
        updateRenderNode(node.id, {
          status: 'offline',
          lastTestMessage: 'Node connection could not be reached.',
        });
        return;
      }
      const res = await fetcher(
        `./api/config/nodes/${encodeURIComponent(node.id)}/test`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(node),
        },
      );
      const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      const rawStatus = String(data.status ?? (res.ok && data.ok !== false ? 'online' : 'offline'));
      const status: RenderNodeStatus =
        rawStatus === 'online' || rawStatus === 'busy' || rawStatus === 'offline'
          ? rawStatus
          : 'offline';
      const message =
        typeof data.message === 'string' && data.message.trim()
          ? data.message.trim()
          : status === 'online'
            ? 'Render node responded and is ready for jobs.'
            : status === 'busy'
              ? 'Render node is reachable and currently busy.'
              : 'Render node did not respond.';
      const details =
        typeof data.details === 'string'
          ? data.details
          : data.error
            ? String(data.error)
            : undefined;
      setConfig((prev) => ({
        ...prev,
        nodes: prev.nodes.map((n) =>
          n.id === node.id
            ? { ...n, status, lastTestMessage: message, lastTestDetails: details }
            : n,
        ),
      }));
    } catch (err) {
      setConfig((prev) => ({
        ...prev,
        nodes: prev.nodes.map((n) =>
          n.id === node.id
            ? {
                ...n,
                status: 'offline',
                lastTestMessage: 'Render node could not be reached.',
                lastTestDetails: err instanceof Error ? err.message : String(err),
              }
            : n,
        ),
      }));
    } finally {
      setTestingNodeId(null);
    }
  };

  const runEngineValidation = async (
    manifest: unknown,
  ): Promise<EngineValidationResult> => {
    const localResult = validateEngineManifest(manifest);
    if (!fetcher) return localResult;
    try {
      const res = await fetcher('./api/engines/validate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(manifest),
      });
      if (!res.ok) return localResult;
      const raw = (await res.json()) as Record<string, unknown>;
      if (typeof raw.valid === 'boolean') {
        const errors = Array.isArray(raw.errors)
          ? (raw.errors as Array<Record<string, unknown>>).map((e) => ({
              pointer: typeof e.pointer === 'string' ? e.pointer : '/',
              message: typeof e.message === 'string' ? e.message : 'Invalid field.',
            }))
          : [];
        return {
          valid: raw.valid,
          summary:
            typeof raw.summary === 'string' && raw.summary.trim()
              ? raw.summary
              : raw.valid
                ? 'Engine manifest is valid.'
                : errors.length === 1
                  ? 'Engine manifest has 1 validation error.'
                  : errors.length > 1
                    ? `Engine manifest has ${errors.length} validation errors.`
                    : 'Engine manifest failed validation.',
          errors,
        };
      }
      return localResult;
    } catch {
      return localResult;
    }
  };

  const handleValidateSelectedEngine = async (entry: EngineEntry) => {
    setValidatingEngineId(entry.manifest.id);
    try {
      const result = await runEngineValidation(entry.manifest);
      setEngines((prev) =>
        prev.map((e) =>
          e.manifest.id === entry.manifest.id ? { ...e, validation: result } : e,
        ),
      );
    } finally {
      setValidatingEngineId(null);
    }
  };

  const handleValidateEngineDraft = async () => {
    try {
      const parsed = JSON.parse(engineJsonDraft) as unknown;
      const result = await runEngineValidation(parsed);
      setAddEngineValidation(result);
    } catch (err) {
      setAddEngineValidation({
        valid: false,
        summary: 'Manifest JSON could not be parsed.',
        errors: [
          {
            pointer: '/',
            message: err instanceof Error ? err.message : 'Syntax error in JSON.',
          },
        ],
      });
    }
  };

  const handleSaveNewEngine = async () => {
    let parsed: EngineManifest;
    try {
      parsed = JSON.parse(engineJsonDraft) as EngineManifest;
    } catch (err) {
      setAddEngineValidation({
        valid: false,
        summary: 'Manifest JSON could not be parsed.',
        errors: [
          {
            pointer: '/',
            message: err instanceof Error ? err.message : 'Syntax error in JSON.',
          },
        ],
      });
      return;
    }

    const result = await runEngineValidation(parsed);
    setAddEngineValidation(result);

    if (fetcher) {
      try {
        await fetcher('./api/engines', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(parsed),
        });
      } catch {
        // Keep local entry visible with its validation status
      }
    }

    const fallbackId =
      typeof parsed.id === 'string' && parsed.id.trim()
        ? parsed.id.trim()
        : makeLocalId('invalid-engine');
    const storedManifest: EngineManifest = {
      ...parsed,
      id: fallbackId,
      name: typeof parsed.name === 'string' ? parsed.name : '',
      version: typeof parsed.version === 'string' ? parsed.version : '',
    };

    const nextEntry: EngineEntry = {
      manifest: storedManifest,
      validation: result,
      recipes: Array.isArray(parsed.recipes) ? parsed.recipes : [],
    };
    setEngines((prev) => {
      const exists = prev.some((e) => e.manifest.id === fallbackId);
      return exists
        ? prev.map((e) => (e.manifest.id === fallbackId ? nextEntry : e))
        : [...prev, nextEntry];
    });
    setSelectedEngineId(fallbackId);
    setShowAddEngine(false);
    setAddEngineValidation(null);
  };

  const handleDuplicateRecipe = async (engineId: string, recipe: EngineRecipe) => {
    const duplicated: EngineRecipe = {
      ...recipe,
      id: makeLocalId('recipe'),
      name: `${recipe.name} copy`,
    };
    setEngines((prev) =>
      prev.map((e) =>
        e.manifest.id === engineId
          ? { ...e, recipes: [...(e.recipes ?? []), duplicated] }
          : e,
      ),
    );
    if (fetcher) {
      try {
        await fetcher(`./api/engines/${encodeURIComponent(engineId)}/recipes`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(duplicated),
        });
      } catch {
        // Optimistic local state preserved
      }
    }
  };

  const handleRenameRecipe = async (
    engineId: string,
    recipeId: string,
    newName: string,
  ) => {
    setEngines((prev) =>
      prev.map((e) =>
        e.manifest.id === engineId
          ? {
              ...e,
              recipes: (e.recipes ?? []).map((r) =>
                r.id === recipeId ? { ...r, name: newName } : r,
              ),
            }
          : e,
      ),
    );
    if (fetcher) {
      try {
        await fetcher(
          `./api/engines/${encodeURIComponent(engineId)}/recipes`,
          {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id: recipeId, name: newName }),
          },
        );
      } catch {
        // Optimistic local state preserved
      }
    }
  };

  const addGate = () => {
    const next: GateConfig = {
      id: makeLocalId('gate'),
      name: `Gate ${config.gates.length + 1}`,
      stage: 'pre-export',
      verdictWords: ['pass', 'revise', 'block'],
      blocks: 'export',
    };
    setSelectedGateId(next.id);
    void persistConfig({ ...config, gates: [...config.gates, next] });
  };

  const updateGate = (id: string, patch: Partial<GateConfig>) => {
    void persistConfig({
      ...config,
      gates: config.gates.map((g) => (g.id === id ? { ...g, ...patch } : g)),
    });
  };

  const deleteGate = (id: string) => {
    const next = config.gates.filter((g) => g.id !== id);
    setSelectedGateId(next[0]?.id ?? null);
    void persistConfig({ ...config, gates: next });
  };

  const duplicateDestination = (source: DestinationConfig) => {
    const { _rawTemplate: _ignored, ...rest } = source;
    const copy: DestinationConfig = {
      ...rest,
      id: makeLocalId('dest'),
      name: `${source.name} copy`,
      isTemplate: false,
      readOnly: false,
    };
    setSelectedDestinationId(copy.id);
    void persistConfig({
      ...config,
      destinations: [...config.destinations, copy],
    });
  };

  const updateDestination = (id: string, patch: Partial<DestinationConfig>) => {
    void persistConfig({
      ...config,
      destinations: config.destinations.map((d) =>
        d.id === id && !d.readOnly && !d.isTemplate ? { ...d, ...patch } : d,
      ),
    });
  };

  const deleteDestination = (id: string) => {
    const next = config.destinations.filter((d) => d.id !== id);
    setSelectedDestinationId(next[0]?.id ?? null);
    void persistConfig({ ...config, destinations: next });
  };

  const addDeliveryTarget = () => {
    const next: DeliveryTargetConfig = {
      id: makeLocalId('delivery'),
      name: `Target ${config.delivery.length + 1}`,
      pluginCapability: 'media.publish',
      verifyAudio: true,
      verifyLoudness: true,
      ready: true,
    };
    setSelectedDeliveryId(next.id);
    void persistConfig({ ...config, delivery: [...config.delivery, next] });
  };

  const updateDeliveryTarget = (id: string, patch: Partial<DeliveryTargetConfig>) => {
    void persistConfig({
      ...config,
      delivery: config.delivery.map((d) => (d.id === id ? { ...d, ...patch } : d)),
    });
  };

  const deleteDeliveryTarget = (id: string) => {
    const next = config.delivery.filter((d) => d.id !== id);
    setSelectedDeliveryId(next[0]?.id ?? null);
    void persistConfig({ ...config, delivery: next });
  };

  const addSequenceAdapter = () => {
    const next: SequenceImportAdapterConfig = {
      id: makeLocalId('seq'),
      name: `Sequence adapter ${config.import.sequenceAdapters.length + 1}`,
      patterns: ['frame_%04d.png'],
      passNames: ['beauty', 'depth'],
      numberingBase: 0,
      cameraFile: 'camera.json',
      beatGridFile: 'beats.json',
    };
    setSelectedSeqAdapterId(next.id);
    void persistConfig({
      ...config,
      import: {
        ...config.import,
        sequenceAdapters: [...config.import.sequenceAdapters, next],
      },
    });
  };

  const updateSequenceAdapter = (
    id: string,
    patch: Partial<SequenceImportAdapterConfig>,
  ) => {
    void persistConfig({
      ...config,
      import: {
        ...config.import,
        sequenceAdapters: config.import.sequenceAdapters.map((a) =>
          a.id === id ? { ...a, ...patch } : a,
        ),
      },
    });
  };

  const deleteSequenceAdapter = (id: string) => {
    const next = config.import.sequenceAdapters.filter((a) => a.id !== id);
    setSelectedSeqAdapterId(next[0]?.id ?? null);
    void persistConfig({
      ...config,
      import: { ...config.import, sequenceAdapters: next },
    });
  };

  const addRunFolderImporter = () => {
    const next: RunFolderImporterConfig = {
      id: makeLocalId('run'),
      name: `Run importer ${config.import.runFolderImporters.length + 1}`,
      folderPattern: 'runs/*',
      manifestFile: 'manifest.json',
      outputPattern: '*.mp4',
      importReferences: true,
    };
    setSelectedRunImporterId(next.id);
    void persistConfig({
      ...config,
      import: {
        ...config.import,
        runFolderImporters: [...config.import.runFolderImporters, next],
      },
    });
  };

  const updateRunFolderImporter = (
    id: string,
    patch: Partial<RunFolderImporterConfig>,
  ) => {
    void persistConfig({
      ...config,
      import: {
        ...config.import,
        runFolderImporters: config.import.runFolderImporters.map((r) =>
          r.id === id ? { ...r, ...patch } : r,
        ),
      },
    });
  };

  const deleteRunFolderImporter = (id: string) => {
    const next = config.import.runFolderImporters.filter((r) => r.id !== id);
    setSelectedRunImporterId(next[0]?.id ?? null);
    void persistConfig({
      ...config,
      import: { ...config.import, runFolderImporters: next },
    });
  };

  // --- Resolved Selected Items ---
  const selectedLibrary =
    config.libraries.find((l) => l.id === selectedLibraryId) ?? config.libraries[0] ?? null;
  const selectedNode =
    config.nodes.find((n) => n.id === selectedNodeId) ?? config.nodes[0] ?? null;
  const selectedEngine =
    engines.find((e) => e.manifest.id === selectedEngineId) ?? engines[0] ?? null;
  const selectedGate =
    config.gates.find((g) => g.id === selectedGateId) ?? config.gates[0] ?? null;
  const selectedDestination =
    config.destinations.find((d) => d.id === selectedDestinationId) ??
    config.destinations[0] ??
    null;
  const selectedDelivery =
    config.delivery.find((d) => d.id === selectedDeliveryId) ?? config.delivery[0] ?? null;
  const selectedSeqAdapter =
    config.import.sequenceAdapters.find((a) => a.id === selectedSeqAdapterId) ??
    config.import.sequenceAdapters[0] ??
    null;
  const selectedRunImporter =
    config.import.runFolderImporters.find((r) => r.id === selectedRunImporterId) ??
    config.import.runFolderImporters[0] ??
    null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Settings"
      data-testid="settings-view"
      data-agent-id="settings"
      className={className ? `vs-settings-root ${className}` : 'vs-settings-root'}
    >
      {loading && <div className="vs-loading-hairline" aria-hidden="true" />}

      {/* Top Header */}
      <header className="vs-settings-topbar">
        <div className="vs-settings-topbar-left">
          <h1 className="vs-settings-title">Settings</h1>
          {saveStatus === 'saving' && (
            <span className="vs-settings-status vs-settings-status-muted">
              <span className="vs-settings-dot is-accent" aria-hidden="true" />
              <span>Saving</span>
            </span>
          )}
          {saveStatus === 'saved' && (
            <span className="vs-settings-status vs-settings-status-muted">
              <span className="vs-settings-dot is-ok" aria-hidden="true" />
              <span>Saved</span>
            </span>
          )}
          {saveStatus === 'error' && (
            <span className="vs-settings-status" role="alert">
              <span className="vs-settings-dot is-err" aria-hidden="true" />
              <span>Could not save settings.</span>
            </span>
          )}
        </div>

        <div className="vs-settings-topbar-right">
          <button
            type="button"
            className="vs-btn vs-btn-ghost"
            aria-label="Close settings"
            data-testid="settings-close-btn"
            onClick={onClose}
          >
            <IconX size={14} stroke={1.75} />
            <span>Close</span>
          </button>
        </div>
      </header>

      {/* Main 200px Left Nav + Right Content */}
      <div className="vs-settings-shell">
        <nav
          className="vs-settings-nav"
          aria-label="Settings sections"
          data-agent-id="settings-nav"
        >
          {SETTINGS_NAV_ITEMS.map((item) => {
            const active = section === item.id;
            return (
              <button
                key={item.id}
                type="button"
                aria-current={active ? 'page' : undefined}
                data-settings-section={item.id}
                className={`vs-settings-nav-item${active ? ' is-active' : ''}`}
                onClick={() => {
                  setSection(item.id);
                  setShowAddEngine(false);
                }}
              >
                {item.icon}
                <span>{item.label}</span>
              </button>
            );
          })}
        </nav>

        <main className="vs-settings-main" data-agent-id={`settings-section:${section}`}>
          <div className="vs-settings-content">
            {saveError && (
              <div className="vs-settings-inline-result" role="alert">
                <p>Changes could not be written to studio configuration.</p>
                <details className="vs-settings-details">
                  <summary>Details</summary>
                  <pre className="vs-settings-mono">{saveError}</pre>
                </details>
              </div>
            )}

            {/* ============================================================
             * 1. Project
             * ============================================================ */}
            {section === 'project' && (
              <>
                <div className="vs-settings-section-head">
                  <h2 className="vs-settings-section-title">Project</h2>
                </div>

                <div
                  className="vs-settings-flat-section"
                  style={{
                    paddingTop: '14px',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '16px',
                  }}
                >
                  <div className="vs-settings-form-grid">
                    <label className="vs-settings-field">
                      <span className="vs-settings-label">Default frame rate</span>
                      <select
                        className="vs-select"
                        value={config.project.defaultFps}
                        onChange={(e) =>
                          updateProject({
                            defaultFps: Number(e.target.value) as 12 | 15 | 24 | 25 | 30 | 60,
                          })
                        }
                      >
                        <option value={12}>12 fps</option>
                        <option value={15}>15 fps</option>
                        <option value={24}>24 fps</option>
                        <option value={25}>25 fps</option>
                        <option value={30}>30 fps</option>
                        <option value={60}>60 fps</option>
                      </select>
                    </label>

                    <label className="vs-settings-field">
                      <span className="vs-settings-label">Default destination</span>
                      <select
                        className="vs-select"
                        value={config.project.defaultDestination}
                        onChange={(e) =>
                          updateProject({ defaultDestination: e.target.value })
                        }
                      >
                        {config.destinations.map((dest) => (
                          <option key={dest.id} value={dest.id}>
                            {dest.name}
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>

                  <details
                    className="vs-settings-advanced"
                    data-testid="settings-project-advanced"
                    style={{
                      borderTop: '1px solid var(--vs-border-subtle)',
                      paddingTop: '12px',
                    }}
                  >
                    <summary
                      className="vs-settings-label"
                      style={{ cursor: 'pointer', userSelect: 'none' }}
                    >
                      Advanced
                    </summary>
                    <div
                      className="vs-settings-form-grid"
                      style={{ marginTop: '12px' }}
                    >
                      <label className="vs-settings-field vs-settings-field-full">
                        <span className="vs-settings-label">Project root</span>
                        <input
                          type="text"
                          className="vs-input vs-mono"
                          value={config.project.root}
                          onChange={(e) => updateProject({ root: e.target.value })}
                          placeholder="./projects"
                        />
                      </label>

                      <label className="vs-settings-field vs-settings-field-full">
                        <span className="vs-settings-label">Music lock file name</span>
                        <input
                          type="text"
                          className="vs-input vs-mono"
                          value={config.project.musicLockFile}
                          onChange={(e) =>
                            updateProject({ musicLockFile: e.target.value })
                          }
                          placeholder="music-lock.json"
                        />
                      </label>
                    </div>
                  </details>
                </div>
              </>
            )}

            {/* ============================================================
             * 2. Libraries
             * ============================================================ */}
            {section === 'libraries' && (
              <>
                <div className="vs-settings-section-head">
                  <h2 className="vs-settings-section-title">Libraries</h2>
                  <button type="button" className="vs-btn" onClick={addLibrary}>
                    <IconPlus size={14} stroke={1.75} />
                    Add library
                  </button>
                </div>

                {config.libraries.length === 0 ? (
                  <div className="vs-settings-empty">
                    <span>Add a shared library to browse media across projects.</span>
                    <button type="button" className="vs-btn" onClick={addLibrary}>
                      <IconPlus size={14} stroke={1.75} />
                      Add library
                    </button>
                  </div>
                ) : (
                  <div className="vs-settings-split">
                    <div className="vs-settings-list" role="listbox" aria-label="Libraries">
                      {config.libraries.map((lib) => (
                        <button
                          key={lib.id}
                          type="button"
                          role="option"
                          aria-selected={selectedLibrary?.id === lib.id}
                          className={`vs-settings-row${
                            selectedLibrary?.id === lib.id ? ' is-selected' : ''
                          }`}
                          onClick={() => setSelectedLibraryId(lib.id)}
                        >
                          <span className="vs-settings-row-main">
                            <span className="vs-settings-row-title">{lib.name}</span>
                            <span className="vs-settings-row-meta vs-settings-mono">
                              {lib.root}
                            </span>
                          </span>
                          <span className="vs-settings-row-meta">
                            {lib.mode === 'copy' ? 'Copy' : 'Reference'}
                          </span>
                        </button>
                      ))}
                    </div>

                    {selectedLibrary && (
                      <div className="vs-settings-card">
                        <div className="vs-settings-card-head">
                          <h3 className="vs-settings-card-title">{selectedLibrary.name}</h3>
                          <button
                            type="button"
                            className="vs-btn vs-settings-remove-btn"
                            onClick={() => deleteLibrary(selectedLibrary.id)}
                          >
                            <IconTrash size={14} stroke={1.75} />
                            Remove
                          </button>
                        </div>

                        <div className="vs-settings-form-grid">
                          <label className="vs-settings-field">
                            <span className="vs-settings-label">Name</span>
                            <input
                              type="text"
                              className="vs-input"
                              value={selectedLibrary.name}
                              onChange={(e) =>
                                updateLibrary(selectedLibrary.id, { name: e.target.value })
                              }
                            />
                          </label>

                          <label className="vs-settings-field">
                            <span className="vs-settings-label">Import mode</span>
                            <select
                              className="vs-select"
                              value={selectedLibrary.mode}
                              onChange={(e) =>
                                updateLibrary(selectedLibrary.id, {
                                  mode: e.target.value as 'copy' | 'reference',
                                })
                              }
                            >
                              <option value="copy">Copy</option>
                              <option value="reference">Reference</option>
                            </select>
                          </label>

                          <label className="vs-settings-field vs-settings-field-full">
                            <span className="vs-settings-label">Root directory</span>
                            <input
                              type="text"
                              className="vs-input vs-mono"
                              value={selectedLibrary.root}
                              onChange={(e) =>
                                updateLibrary(selectedLibrary.id, { root: e.target.value })
                              }
                              placeholder="./libraries/shared"
                            />
                          </label>
                        </div>

                        <div className="vs-settings-toggle-row">
                          <label className="vs-settings-toggle-label">
                            <input
                              type="checkbox"
                              checked={selectedLibrary.readOnly}
                              onChange={(e) =>
                                updateLibrary(selectedLibrary.id, {
                                  readOnly: e.target.checked,
                                })
                              }
                            />
                            <span>Read-only (protect source files from edits)</span>
                          </label>
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </>
            )}

            {/* ============================================================
             * 3. Render nodes
             * ============================================================ */}
            {section === 'nodes' && (
              <>
                <div className="vs-settings-section-head">
                  <h2 className="vs-settings-section-title">Render nodes</h2>
                  <button type="button" className="vs-btn" onClick={addRenderNode}>
                    <IconPlus size={14} stroke={1.75} />
                    Add node
                  </button>
                </div>

                {config.nodes.length === 0 ? (
                  <div className="vs-settings-empty" data-testid="settings-nodes-empty">
                    <span>Add a render node to run generations.</span>
                    <button type="button" className="vs-btn" onClick={addRenderNode}>
                      <IconPlus size={14} stroke={1.75} />
                      Add node
                    </button>
                  </div>
                ) : (
                  <div className="vs-settings-split">
                    <div className="vs-settings-list" role="listbox" aria-label="Render nodes">
                      {config.nodes.map((node) => (
                        <button
                          key={node.id}
                          type="button"
                          role="option"
                          aria-selected={selectedNode?.id === node.id}
                          data-node-id={node.id}
                          className={`vs-settings-row${
                            selectedNode?.id === node.id ? ' is-selected' : ''
                          }`}
                          onClick={() => setSelectedNodeId(node.id)}
                        >
                          <span className="vs-settings-row-main">
                            <span className="vs-settings-row-title">{node.name}</span>
                            <span
                              className="vs-settings-row-meta"
                              data-testid={`node-transport-summary-${node.id}`}
                            >
                              {[
                                formatTransportKindLabel(node.transportKind),
                                node.gpuLabel || node.address || 'Not configured',
                              ].join(' · ')}
                            </span>
                          </span>
                          {renderNodeStatusBadge(node.status)}
                        </button>
                      ))}
                    </div>

                    {selectedNode && (
                      <div className="vs-settings-card" data-testid={`node-detail-${selectedNode.id}`}>
                        <div className="vs-settings-card-head">
                          <div>
                            <h3 className="vs-settings-card-title">{selectedNode.name}</h3>
                            <div style={{ marginTop: 2 }}>
                              {renderNodeStatusBadge(selectedNode.status)}
                            </div>
                          </div>
                          <div className="vs-settings-section-actions">
                            <button
                              type="button"
                              className="vs-btn"
                              disabled={testingNodeId === selectedNode.id}
                              onClick={() => void handleTestNodeConnection(selectedNode)}
                            >
                              <IconPlugConnected size={14} stroke={1.75} />
                              {testingNodeId === selectedNode.id
                                ? 'Testing...'
                                : 'Test connection'}
                            </button>
                            <button
                              type="button"
                              className="vs-btn vs-settings-remove-btn"
                              onClick={() => deleteRenderNode(selectedNode.id)}
                            >
                              <IconTrash size={14} stroke={1.75} />
                              Remove
                            </button>
                          </div>
                        </div>

                        {selectedNode.lastTestMessage && (
                          <div
                            className="vs-settings-inline-result"
                            role="status"
                            data-testid="node-test-result"
                          >
                            <p>{selectedNode.lastTestMessage}</p>
                            {selectedNode.lastTestDetails && (
                              <details className="vs-settings-details">
                                <summary>Details</summary>
                                <pre className="vs-settings-mono">
                                  {selectedNode.lastTestDetails}
                                </pre>
                              </details>
                            )}
                          </div>
                        )}

                        <div className="vs-settings-form-grid">
                          <label className="vs-settings-field">
                            <span className="vs-settings-label">Name</span>
                            <input
                              type="text"
                              className="vs-input"
                              value={selectedNode.name}
                              onChange={(e) =>
                                updateRenderNode(selectedNode.id, { name: e.target.value })
                              }
                            />
                          </label>

                          <label className="vs-settings-field">
                            <span className="vs-settings-label">Transport</span>
                            <select
                              className="vs-select"
                              data-testid="node-transport-kind-select"
                              value={selectedNode.transportKind ?? 'http'}
                              onChange={(e) =>
                                updateRenderNode(selectedNode.id, {
                                  transportKind: e.target.value as SourceTransportKind,
                                })
                              }
                            >
                              {RENDER_NODE_TRANSPORT_OPTIONS.map((opt) => (
                                <option key={opt.value} value={opt.value}>
                                  {opt.label}
                                </option>
                              ))}
                            </select>
                          </label>

                          <label className="vs-settings-field">
                            <span className="vs-settings-label">Address or mesh peer</span>
                            <input
                              type="text"
                              className="vs-input vs-mono"
                              value={selectedNode.address}
                              onChange={(e) =>
                                updateRenderNode(selectedNode.id, { address: e.target.value })
                              }
                              placeholder={
                                RENDER_NODE_TRANSPORT_OPTIONS.find(
                                  (opt) => opt.value === (selectedNode.transportKind ?? 'http'),
                                )?.placeholder ?? 'https://host:port'
                              }
                            />
                          </label>

                          <label className="vs-settings-field">
                            <span className="vs-settings-label">GPU label</span>
                            <input
                              type="text"
                              className="vs-input"
                              value={selectedNode.gpuLabel}
                              onChange={(e) =>
                                updateRenderNode(selectedNode.id, { gpuLabel: e.target.value })
                              }
                              placeholder="24 GB GPU"
                            />
                          </label>

                          <label className="vs-settings-field">
                            <span className="vs-settings-label">Concurrency</span>
                            <input
                              type="number"
                              min={1}
                              max={32}
                              className="vs-input vs-mono"
                              value={selectedNode.concurrency}
                              onChange={(e) =>
                                updateRenderNode(selectedNode.id, {
                                  concurrency: Math.max(1, Number(e.target.value) || 1),
                                })
                              }
                            />
                          </label>

                          <div className="vs-settings-field vs-settings-field-full">
                            <span className="vs-settings-label">Engines</span>
                            {(() => {
                              const availableEngines: Array<{ id: string; label: string }> = engines.map(
                                (entry) => ({
                                  id: entry.manifest.id,
                                  label: entry.manifest.name || entry.manifest.id,
                                }),
                              );
                              for (const assignedId of selectedNode.engines) {
                                if (!availableEngines.some((e) => e.id === assignedId)) {
                                  availableEngines.push({ id: assignedId, label: assignedId });
                                }
                              }
                              if (availableEngines.length === 0) {
                                return (
                                  <span className="vs-settings-muted">
                                    No engines registered yet. Add an engine in the Engines section.
                                  </span>
                                );
                              }
                              return (
                                <div
                                  className="vs-settings-engine-picker"
                                  role="group"
                                  aria-label="Node engines"
                                  data-testid="node-engines-multiselect"
                                >
                                  {availableEngines.map((eng) => {
                                    const checked = selectedNode.engines.includes(eng.id);
                                    return (
                                      <label
                                        key={eng.id}
                                        className={`vs-settings-engine-option${
                                          checked ? ' is-checked' : ''
                                        }`}
                                      >
                                        <input
                                          type="checkbox"
                                          checked={checked}
                                          onChange={(e) => {
                                            const nextEngines = e.target.checked
                                              ? Array.from(
                                                  new Set([...selectedNode.engines, eng.id]),
                                                )
                                              : selectedNode.engines.filter((id) => id !== eng.id);
                                            updateRenderNode(selectedNode.id, {
                                              engines: nextEngines,
                                            });
                                          }}
                                        />
                                        <span>{eng.label}</span>
                                      </label>
                                    );
                                  })}
                                </div>
                              );
                            })()}
                          </div>

                          <div className="vs-settings-field vs-settings-field-full">
                            <span className="vs-settings-label">Secret reference</span>
                            <div
                              className="vs-settings-secret-combined"
                              data-testid="node-secret-combined-row"
                            >
                              <IconKey size={14} stroke={1.75} className="shrink-0" />
                              <input
                                type="text"
                                aria-label="Secret reference name"
                                className="vs-input vs-mono"
                                style={{ flex: 1, minWidth: 140 }}
                                value={selectedNode.secretName ?? ''}
                                onChange={(e) =>
                                  updateRenderNode(selectedNode.id, {
                                    secretName: e.target.value.trim() || undefined,
                                  })
                                }
                                placeholder="RENDER_NODE_SECRET"
                              />
                              {selectedNode.secretName && (
                                <>
                                  <span
                                    className="vs-settings-secret-inline-status"
                                    data-testid={`secret-ref-${selectedNode.secretName}`}
                                  >
                                    Uses secret{' '}
                                    <span className="vs-settings-mono">
                                      {selectedNode.secretName}
                                    </span>
                                  </span>
                                  <button
                                    type="button"
                                    className="vs-btn shrink-0"
                                    onClick={() => {
                                      window.domios?.action?.('request_secret', {
                                        name: selectedNode.secretName,
                                      });
                                    }}
                                  >
                                    Request secret
                                  </button>
                                </>
                              )}
                            </div>
                          </div>
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </>
            )}

            {/* ============================================================
             * 4. Engines
             * ============================================================ */}
            {section === 'engines' && (
              <>
                <div className="vs-settings-section-head">
                  <h2 className="vs-settings-section-title">Engines</h2>
                  <button
                    type="button"
                    className="vs-btn"
                    onClick={() => {
                      setShowAddEngine((v) => !v);
                      setAddEngineValidation(null);
                    }}
                  >
                    <IconPlus size={14} stroke={1.75} />
                    Add engine
                  </button>
                </div>

                {showAddEngine && (
                  <div className="vs-settings-card" data-testid="add-engine-panel">
                    <div className="vs-settings-card-head">
                      <h3 className="vs-settings-card-title">Add engine manifest</h3>
                      <button
                        type="button"
                        className="vs-btn vs-btn-ghost vs-btn-icon"
                        aria-label="Close add engine form"
                        onClick={() => setShowAddEngine(false)}
                      >
                        <IconX size={14} stroke={1.75} />
                      </button>
                    </div>

                    <label className="vs-settings-field">
                      <span className="vs-settings-label">Manifest JSON</span>
                      <textarea
                        className="vs-textarea vs-settings-json-textarea"
                        value={engineJsonDraft}
                        onChange={(e) => setEngineJsonDraft(e.target.value)}
                      />
                    </label>

                    {addEngineValidation && (
                      <div
                        className="vs-settings-inline-result"
                        role={addEngineValidation.valid ? 'status' : 'alert'}
                        data-testid="add-engine-validation-result"
                      >
                        <span className="vs-settings-status">
                          <span
                            className={`vs-settings-dot ${addEngineValidation.valid ? 'is-ok' : 'is-err'}`}
                            aria-hidden="true"
                          />
                          <span>{addEngineValidation.valid ? 'Valid' : 'Invalid'}</span>
                        </span>
                        <p>{addEngineValidation.summary}</p>
                        {addEngineValidation.errors.length > 0 && (
                          <details className="vs-settings-details" open>
                            <summary>Details</summary>
                            <ul className="vs-settings-pointer-list">
                              {addEngineValidation.errors.map((issue, idx) => (
                                <li
                                  key={`${issue.pointer}-${idx}`}
                                  className="vs-settings-pointer-item"
                                >
                                  <span className="vs-settings-pointer-path">
                                    {issue.pointer}
                                  </span>
                                  <span className="vs-settings-pointer-msg">
                                    {issue.message}
                                  </span>
                                </li>
                              ))}
                            </ul>
                          </details>
                        )}
                      </div>
                    )}

                    <div className="vs-settings-card-footer">
                      <button
                        type="button"
                        className="vs-btn"
                        onClick={() => void handleValidateEngineDraft()}
                      >
                        Validate
                      </button>
                      <div className="vs-settings-section-actions">
                        <button
                          type="button"
                          className="vs-btn vs-btn-ghost"
                          onClick={() => setShowAddEngine(false)}
                        >
                          Cancel
                        </button>
                        <button
                          type="button"
                          className="vs-btn"
                          onClick={() => void handleSaveNewEngine()}
                        >
                          Save engine
                        </button>
                      </div>
                    </div>
                  </div>
                )}

                {engines.length === 0 ? (
                  <div className="vs-settings-empty">
                    <span>Add an engine manifest to declare generation inputs and parameters.</span>
                    <button
                      type="button"
                      className="vs-btn"
                      onClick={() => setShowAddEngine(true)}
                    >
                      <IconPlus size={14} stroke={1.75} />
                      Add engine
                    </button>
                  </div>
                ) : (
                  <div className="vs-settings-split">
                    <div className="vs-settings-list" role="listbox" aria-label="Engines">
                      {engines.map((entry) => {
                        const isValid =
                          (entry.validation ?? validateEngineManifest(entry.manifest)).valid;
                        return (
                          <button
                            key={entry.manifest.id}
                            type="button"
                            role="option"
                            aria-selected={selectedEngine?.manifest.id === entry.manifest.id}
                            data-engine-id={entry.manifest.id}
                            className={`vs-settings-row${
                              selectedEngine?.manifest.id === entry.manifest.id
                                ? ' is-selected'
                                : ''
                            }`}
                            onClick={() => setSelectedEngineId(entry.manifest.id)}
                          >
                            <span className="vs-settings-row-main">
                              <span className="vs-settings-row-title">
                                {entry.manifest.name || entry.manifest.id}
                              </span>
                              <span className="vs-settings-row-meta vs-settings-mono">
                                {[
                                  getManifestAdapterType(entry.manifest),
                                  entry.manifest.version?.trim(),
                                ]
                                  .filter(Boolean)
                                  .join(' · ')}
                              </span>
                            </span>
                            <span className="vs-settings-status">
                              <span
                                className={`vs-settings-dot ${isValid ? 'is-ok' : 'is-err'}`}
                                aria-hidden="true"
                              />
                              <span>{isValid ? 'Valid' : 'Invalid'}</span>
                            </span>
                          </button>
                        );
                      })}
                    </div>

                    {selectedEngine && (
                      <EngineManifestDetail
                        manifest={selectedEngine.manifest}
                        validation={selectedEngine.validation}
                        validating={validatingEngineId === selectedEngine.manifest.id}
                        onValidate={() => void handleValidateSelectedEngine(selectedEngine)}
                        recipes={selectedEngine.recipes ?? []}
                        onDuplicateRecipe={(recipe) =>
                          void handleDuplicateRecipe(selectedEngine.manifest.id, recipe)
                        }
                        onRenameRecipe={(recipeId, newName) =>
                          void handleRenameRecipe(
                            selectedEngine.manifest.id,
                            recipeId,
                            newName,
                          )
                        }
                      />
                    )}
                  </div>
                )}
              </>
            )}

            {/* ============================================================
             * 5. Gates
             * ============================================================ */}
            {section === 'gates' && (
              <>
                <div className="vs-settings-section-head">
                  <h2 className="vs-settings-section-title">Gates</h2>
                  <button type="button" className="vs-btn" onClick={addGate}>
                    <IconPlus size={14} stroke={1.75} />
                    Add gate
                  </button>
                </div>

                {config.gates.length === 0 ? (
                  <div className="vs-settings-empty">
                    <span>Add a review gate to check clips before queueing or export.</span>
                    <button type="button" className="vs-btn" onClick={addGate}>
                      <IconPlus size={14} stroke={1.75} />
                      Add gate
                    </button>
                  </div>
                ) : (
                  <div className="vs-settings-split">
                    <div className="vs-settings-list" role="listbox" aria-label="Gates">
                      {config.gates.map((gate) => (
                        <button
                          key={gate.id}
                          type="button"
                          role="option"
                          aria-selected={selectedGate?.id === gate.id}
                          className={`vs-settings-row${
                            selectedGate?.id === gate.id ? ' is-selected' : ''
                          }`}
                          onClick={() => setSelectedGateId(gate.id)}
                        >
                          <span className="vs-settings-row-main">
                            <span className="vs-settings-row-title">{gate.name}</span>
                            <span className="vs-settings-row-meta">{gate.stage}</span>
                          </span>
                          <span className="vs-settings-row-meta">
                            {gate.blocks === 'none'
                              ? 'Advisory'
                              : `Blocks ${gate.blocks}`}
                          </span>
                        </button>
                      ))}
                    </div>

                    {selectedGate && (
                      <div className="vs-settings-card">
                        <div className="vs-settings-card-head">
                          <h3 className="vs-settings-card-title">{selectedGate.name}</h3>
                          <button
                            type="button"
                            className="vs-btn vs-settings-remove-btn"
                            onClick={() => deleteGate(selectedGate.id)}
                          >
                            <IconTrash size={14} stroke={1.75} />
                            Remove
                          </button>
                        </div>

                        <div className="vs-settings-form-grid">
                          <label className="vs-settings-field">
                            <span className="vs-settings-label">Name</span>
                            <input
                              type="text"
                              className="vs-input"
                              value={selectedGate.name}
                              onChange={(e) =>
                                updateGate(selectedGate.id, { name: e.target.value })
                              }
                            />
                          </label>

                          <label className="vs-settings-field">
                            <span className="vs-settings-label">Stage</span>
                            <input
                              type="text"
                              className="vs-input"
                              value={selectedGate.stage}
                              onChange={(e) =>
                                updateGate(selectedGate.id, { stage: e.target.value })
                              }
                              placeholder="pre-export"
                            />
                          </label>

                          <label className="vs-settings-field">
                            <span className="vs-settings-label">Verdict words</span>
                            <input
                              type="text"
                              className="vs-input"
                              value={selectedGate.verdictWords.join(', ')}
                              onChange={(e) =>
                                updateGate(selectedGate.id, {
                                  verdictWords: splitCsv(e.target.value),
                                })
                              }
                              placeholder="pass, revise, block"
                            />
                          </label>

                          <label className="vs-settings-field">
                            <span className="vs-settings-label">Blocks</span>
                            <select
                              className="vs-select"
                              value={selectedGate.blocks}
                              onChange={(e) =>
                                updateGate(selectedGate.id, {
                                  blocks: e.target.value as 'queue' | 'export' | 'none',
                                })
                              }
                            >
                              <option value="queue">Queue</option>
                              <option value="export">Export</option>
                              <option value="none">Nothing</option>
                            </select>
                          </label>
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </>
            )}

            {/* ============================================================
             * 6. Destinations (Templates read-only with Duplicate)
             * ============================================================ */}
            {section === 'destinations' && (
              <>
                <div className="vs-settings-section-head">
                  <h2 className="vs-settings-section-title">Destinations</h2>
                </div>

                <div className="vs-settings-split">
                  <div className="vs-settings-list" role="listbox" aria-label="Destinations">
                    {config.destinations.map((dest) => {
                      const isReadOnly = Boolean(dest.readOnly || dest.isTemplate);
                      return (
                        <button
                          key={dest.id}
                          type="button"
                          role="option"
                          aria-selected={selectedDestination?.id === dest.id}
                          data-destination-id={dest.id}
                          data-agent-id={`destination:${dest.id}`}
                          className={`vs-settings-row${
                            selectedDestination?.id === dest.id ? ' is-selected' : ''
                          }`}
                          onClick={() => setSelectedDestinationId(dest.id)}
                        >
                          <span className="vs-settings-row-main">
                            <span className="vs-settings-row-title">{dest.name}</span>
                            <span className="vs-settings-row-meta vs-settings-mono">
                              {dest.width}×{dest.height} ·{' '}
                              {deriveAspectRatioFromDimensions(dest.width, dest.height)} ·{' '}
                              {dest.fps} fps
                            </span>
                          </span>
                          <span className="vs-settings-row-meta">
                            {isReadOnly ? 'Template' : 'Custom'}
                          </span>
                        </button>
                      );
                    })}
                  </div>

                  {selectedDestination && (() => {
                    const isReadOnly = Boolean(
                      selectedDestination.readOnly || selectedDestination.isTemplate,
                    );
                    return (
                      <div
                        className="vs-settings-card"
                        data-testid={`destination-detail-${selectedDestination.id}`}
                      >
                        <div className="vs-settings-card-head">
                          <div>
                            <h3 className="vs-settings-card-title">
                              {selectedDestination.name}
                            </h3>
                            <span className="vs-settings-row-meta">
                              {isReadOnly
                                ? 'Read-only template · Duplicate to customize'
                                : 'Custom destination'}
                            </span>
                          </div>
                          <div className="vs-settings-section-actions">
                            <button
                              type="button"
                              className="vs-btn"
                              onClick={() => duplicateDestination(selectedDestination)}
                            >
                              <IconCopy size={14} stroke={1.75} />
                              Duplicate
                            </button>
                            {!isReadOnly && (
                              <button
                                type="button"
                                className="vs-btn vs-settings-remove-btn"
                                onClick={() => deleteDestination(selectedDestination.id)}
                              >
                                <IconTrash size={14} stroke={1.75} />
                                Remove
                              </button>
                            )}
                          </div>
                        </div>

                        <div className="vs-settings-form-grid">
                          <label className="vs-settings-field vs-settings-field-full">
                            <span className="vs-settings-label">Name</span>
                            <input
                              type="text"
                              className="vs-input"
                              disabled={isReadOnly}
                              value={selectedDestination.name}
                              onChange={(e) =>
                                updateDestination(selectedDestination.id, {
                                  name: e.target.value,
                                })
                              }
                            />
                          </label>

                          <label className="vs-settings-field">
                            <span className="vs-settings-label">Width</span>
                            <input
                              type="number"
                              className="vs-input vs-mono"
                              disabled={isReadOnly}
                              value={selectedDestination.width}
                              onChange={(e) => {
                                const nextW = Math.max(64, Number(e.target.value) || 1920);
                                updateDestination(selectedDestination.id, {
                                  width: nextW,
                                  aspectRatio: deriveAspectRatioFromDimensions(
                                    nextW,
                                    selectedDestination.height,
                                  ),
                                });
                              }}
                            />
                          </label>

                          <label className="vs-settings-field">
                            <span className="vs-settings-label">Height</span>
                            <input
                              type="number"
                              className="vs-input vs-mono"
                              disabled={isReadOnly}
                              value={selectedDestination.height}
                              onChange={(e) => {
                                const nextH = Math.max(64, Number(e.target.value) || 1080);
                                updateDestination(selectedDestination.id, {
                                  height: nextH,
                                  aspectRatio: deriveAspectRatioFromDimensions(
                                    selectedDestination.width,
                                    nextH,
                                  ),
                                });
                              }}
                            />
                          </label>

                          <div className="vs-settings-field">
                            <span className="vs-settings-label">Aspect</span>
                            <div
                              className="vs-settings-readonly-val vs-settings-mono"
                              data-testid="destination-aspect-readonly"
                            >
                              {deriveAspectRatioFromDimensions(
                                selectedDestination.width,
                                selectedDestination.height,
                              )}
                            </div>
                          </div>

                          <label className="vs-settings-field">
                            <span className="vs-settings-label">Frame rate</span>
                            <select
                              className="vs-select"
                              disabled={isReadOnly}
                              value={selectedDestination.fps}
                              onChange={(e) =>
                                updateDestination(selectedDestination.id, {
                                  fps: Number(e.target.value) as 12 | 15 | 24 | 25 | 30 | 60,
                                })
                              }
                            >
                              <option value={12}>12 fps</option>
                              <option value={15}>15 fps</option>
                              <option value={24}>24 fps</option>
                              <option value={25}>25 fps</option>
                              <option value={30}>30 fps</option>
                              <option value={60}>60 fps</option>
                            </select>
                          </label>

                          <label className="vs-settings-field">
                            <span className="vs-settings-label">Loudness target (LUFS)</span>
                            <input
                              type="number"
                              step={0.5}
                              className="vs-input vs-mono"
                              disabled={isReadOnly}
                              value={selectedDestination.lufsTarget}
                              onChange={(e) =>
                                updateDestination(selectedDestination.id, {
                                  lufsTarget: Number(e.target.value),
                                })
                              }
                            />
                          </label>

                          <label className="vs-settings-field">
                            <span className="vs-settings-label">True-peak limit (dBTP)</span>
                            <input
                              type="number"
                              step={0.1}
                              className="vs-input vs-mono"
                              disabled={isReadOnly}
                              value={selectedDestination.truePeakLimit}
                              onChange={(e) =>
                                updateDestination(selectedDestination.id, {
                                  truePeakLimit: Number(e.target.value),
                                })
                              }
                            />
                          </label>

                          <label className="vs-settings-field">
                            <span className="vs-settings-label">Framing</span>
                            <select
                              className="vs-select"
                              disabled={isReadOnly}
                              value={selectedDestination.framing}
                              onChange={(e) =>
                                updateDestination(selectedDestination.id, {
                                  framing: e.target.value as DestinationFraming,
                                })
                              }
                            >
                              <option value="crop">Crop</option>
                              <option value="blurred-fill">Blurred fill</option>
                              <option value="letterbox">Letterbox</option>
                            </select>
                          </label>

                          <label className="vs-settings-field">
                            <span className="vs-settings-label">Safe-area template</span>
                            <select
                              className="vs-select"
                              data-testid="destination-safe-area-select"
                              disabled={isReadOnly}
                              value={selectedDestination.safeAreaTemplate}
                              onChange={(e) =>
                                updateDestination(selectedDestination.id, {
                                  safeAreaTemplate: e.target.value,
                                })
                              }
                            >
                              {SAFE_AREA_TEMPLATE_OPTIONS.map((opt) => (
                                <option key={opt.value} value={opt.value}>
                                  {opt.label}
                                </option>
                              ))}
                              {!SAFE_AREA_TEMPLATE_OPTIONS.some(
                                (o) => o.value === selectedDestination.safeAreaTemplate,
                              ) && (
                                <option value={selectedDestination.safeAreaTemplate}>
                                  {selectedDestination.safeAreaTemplate}
                                </option>
                              )}
                            </select>
                          </label>
                        </div>

                        <div className="vs-settings-toggle-row">
                          <label className="vs-settings-toggle-label">
                            <input
                              type="checkbox"
                              data-testid="destination-guide-passes-toggle"
                              disabled={isReadOnly}
                              checked={
                                selectedDestination.includeGuidePasses !== undefined
                                  ? selectedDestination.includeGuidePasses
                                  : selectedDestination.guidePasses.length > 0
                              }
                              onChange={(e) =>
                                updateDestination(selectedDestination.id, {
                                  includeGuidePasses: e.target.checked,
                                  guidePasses: e.target.checked
                                    ? selectedDestination.guidePasses.length > 0
                                      ? selectedDestination.guidePasses
                                      : ['guide-passes']
                                    : [],
                                })
                              }
                            />
                            <span>Include guide passes</span>
                          </label>
                        </div>

                        <div className="vs-settings-toggle-row">
                          <label className="vs-settings-toggle-label">
                            <input
                              type="checkbox"
                              data-testid="destination-reveal-toggle"
                              disabled={isReadOnly}
                              checked={
                                selectedDestination.includeReveal !== undefined
                                  ? selectedDestination.includeReveal
                                  : selectedDestination.revealFlags.length > 0
                              }
                              onChange={(e) =>
                                updateDestination(selectedDestination.id, {
                                  includeReveal: e.target.checked,
                                  revealFlags: e.target.checked
                                    ? selectedDestination.revealFlags.length > 0
                                      ? selectedDestination.revealFlags
                                      : ['include-reveal']
                                    : [],
                                })
                              }
                            />
                            <span>Include reveal</span>
                          </label>
                        </div>
                      </div>
                    );
                  })()}
                </div>
              </>
            )}

            {/* ============================================================
             * 7. Delivery
             * ============================================================ */}
            {section === 'delivery' && (
              <>
                <div className="vs-settings-section-head">
                  <h2 className="vs-settings-section-title">Delivery</h2>
                  <button type="button" className="vs-btn" onClick={addDeliveryTarget}>
                    <IconPlus size={14} stroke={1.75} />
                    Add target
                  </button>
                </div>

                {config.delivery.length === 0 ? (
                  <div className="vs-settings-empty">
                    <span>Add a delivery target to verify audio and hand off finished renders.</span>
                    <button type="button" className="vs-btn" onClick={addDeliveryTarget}>
                      <IconPlus size={14} stroke={1.75} />
                      Add target
                    </button>
                  </div>
                ) : (
                  <div className="vs-settings-split">
                    <div className="vs-settings-list" role="listbox" aria-label="Delivery targets">
                      {config.delivery.map((target) => {
                        const isReady = Boolean(
                          target.pluginCapability.trim() && target.ready !== false,
                        );
                        return (
                          <button
                            key={target.id}
                            type="button"
                            role="option"
                            aria-selected={selectedDelivery?.id === target.id}
                            className={`vs-settings-row${
                              selectedDelivery?.id === target.id ? ' is-selected' : ''
                            }`}
                            onClick={() => setSelectedDeliveryId(target.id)}
                          >
                            <span className="vs-settings-row-main">
                              <span className="vs-settings-row-title">{target.name}</span>
                              <span className="vs-settings-row-meta vs-settings-mono">
                                {target.pluginCapability || 'No capability set'}
                              </span>
                            </span>
                            <span className="vs-settings-status">
                              <span
                                className={`vs-settings-dot ${isReady ? 'is-ok' : 'is-warn'}`}
                                aria-hidden="true"
                              />
                              <span>
                                {isReady ? `Ready for ${target.name}` : 'Not ready'}
                              </span>
                            </span>
                          </button>
                        );
                      })}
                    </div>

                    {selectedDelivery && (
                      <div className="vs-settings-card">
                        <div className="vs-settings-card-head">
                          <div>
                            <h3 className="vs-settings-card-title">{selectedDelivery.name}</h3>
                            <span className="vs-settings-status">
                              <span
                                className={`vs-settings-dot ${
                                  selectedDelivery.pluginCapability.trim() &&
                                  selectedDelivery.ready !== false
                                    ? 'is-ok'
                                    : 'is-warn'
                                }`}
                                aria-hidden="true"
                              />
                              <span>
                                {selectedDelivery.pluginCapability.trim() &&
                                selectedDelivery.ready !== false
                                  ? `Ready for ${selectedDelivery.name}`
                                  : 'Not ready'}
                              </span>
                            </span>
                          </div>
                          <button
                            type="button"
                            className="vs-btn vs-settings-remove-btn"
                            onClick={() => deleteDeliveryTarget(selectedDelivery.id)}
                          >
                            <IconTrash size={14} stroke={1.75} />
                            Remove
                          </button>
                        </div>

                        <div className="vs-settings-form-grid">
                          <label className="vs-settings-field">
                            <span className="vs-settings-label">Name</span>
                            <input
                              type="text"
                              className="vs-input"
                              value={selectedDelivery.name}
                              onChange={(e) =>
                                updateDeliveryTarget(selectedDelivery.id, {
                                  name: e.target.value,
                                })
                              }
                            />
                          </label>

                          <label className="vs-settings-field">
                            <span className="vs-settings-label">Plugin capability</span>
                            <input
                              type="text"
                              className="vs-input vs-mono"
                              value={selectedDelivery.pluginCapability}
                              onChange={(e) =>
                                updateDeliveryTarget(selectedDelivery.id, {
                                  pluginCapability: e.target.value,
                                })
                              }
                              placeholder="media.publish"
                            />
                          </label>

                          <label className="vs-settings-field vs-settings-field-full">
                            <span className="vs-settings-label">Secret reference name</span>
                            <input
                              type="text"
                              className="vs-input vs-mono"
                              value={selectedDelivery.secretName ?? ''}
                              onChange={(e) =>
                                updateDeliveryTarget(selectedDelivery.id, {
                                  secretName: e.target.value.trim() || undefined,
                                })
                              }
                              placeholder="DELIVERY_PLUGIN_SECRET"
                            />
                          </label>
                        </div>

                        {selectedDelivery.secretName && (
                          <SecretReferenceRow secretName={selectedDelivery.secretName} />
                        )}

                        <div className="vs-settings-toggle-row">
                          <label className="vs-settings-toggle-label">
                            <input
                              type="checkbox"
                              checked={selectedDelivery.verifyAudio}
                              onChange={(e) =>
                                updateDeliveryTarget(selectedDelivery.id, {
                                  verifyAudio: e.target.checked,
                                })
                              }
                            />
                            <span>Verify audio stream before delivery</span>
                          </label>
                        </div>

                        <div className="vs-settings-toggle-row">
                          <label className="vs-settings-toggle-label">
                            <input
                              type="checkbox"
                              checked={selectedDelivery.verifyLoudness}
                              onChange={(e) =>
                                updateDeliveryTarget(selectedDelivery.id, {
                                  verifyLoudness: e.target.checked,
                                })
                              }
                            />
                            <span>Verify loudness against destination LUFS target</span>
                          </label>
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </>
            )}

            {/* ============================================================
             * 8. Import (Source Sequence Adapters & Run-Folder Importers)
             * ============================================================ */}
            {section === 'import' && (
              <>
                <div className="vs-settings-section-head">
                  <h2 className="vs-settings-section-title">Import</h2>
                </div>

                {/* Source Sequence Adapters */}
                <div className="vs-settings-subsection">
                  <div className="vs-settings-card-head" style={{ borderBottom: 0, paddingBottom: 0 }}>
                    <h3 className="vs-settings-card-title">Source sequence adapters</h3>
                    <button type="button" className="vs-btn" onClick={addSequenceAdapter}>
                      <IconPlus size={14} stroke={1.75} />
                      Add sequence adapter
                    </button>
                  </div>

                  {config.import.sequenceAdapters.length === 0 ? (
                    <div className="vs-settings-empty">
                      <span>No source sequence adapters configured.</span>
                    </div>
                  ) : (
                    <div className="vs-settings-split">
                      <div
                        className="vs-settings-list"
                        role="listbox"
                        aria-label="Source sequence adapters"
                      >
                        {config.import.sequenceAdapters.map((adapter) => (
                          <button
                            key={adapter.id}
                            type="button"
                            role="option"
                            aria-selected={selectedSeqAdapter?.id === adapter.id}
                            className={`vs-settings-row${
                              selectedSeqAdapter?.id === adapter.id ? ' is-selected' : ''
                            }`}
                            onClick={() => setSelectedSeqAdapterId(adapter.id)}
                          >
                            <span className="vs-settings-row-main">
                              <span className="vs-settings-row-title">{adapter.name}</span>
                              <span className="vs-settings-row-meta vs-settings-mono">
                                {adapter.patterns.join(', ')}
                              </span>
                            </span>
                            <span className="vs-settings-row-meta">
                              {adapter.numberingBase}-based
                            </span>
                          </button>
                        ))}
                      </div>

                      {selectedSeqAdapter && (
                        <div className="vs-settings-card">
                          <div className="vs-settings-card-head">
                            <h4 className="vs-settings-card-title">{selectedSeqAdapter.name}</h4>
                            <button
                              type="button"
                              className="vs-btn vs-settings-remove-btn"
                              onClick={() => deleteSequenceAdapter(selectedSeqAdapter.id)}
                            >
                              <IconTrash size={14} stroke={1.75} />
                              Remove
                            </button>
                          </div>

                          <div className="vs-settings-form-grid">
                            <label className="vs-settings-field">
                              <span className="vs-settings-label">Name</span>
                              <input
                                type="text"
                                className="vs-input"
                                value={selectedSeqAdapter.name}
                                onChange={(e) =>
                                  updateSequenceAdapter(selectedSeqAdapter.id, {
                                    name: e.target.value,
                                  })
                                }
                              />
                            </label>

                            <label className="vs-settings-field">
                              <span className="vs-settings-label">Numbering base</span>
                              <select
                                className="vs-select"
                                value={selectedSeqAdapter.numberingBase}
                                onChange={(e) =>
                                  updateSequenceAdapter(selectedSeqAdapter.id, {
                                    numberingBase: Number(e.target.value) === 1 ? 1 : 0,
                                  })
                                }
                              >
                                <option value={0}>0-based</option>
                                <option value={1}>1-based</option>
                              </select>
                            </label>

                            <label className="vs-settings-field">
                              <span className="vs-settings-label">File patterns</span>
                              <input
                                type="text"
                                className="vs-input vs-mono"
                                value={selectedSeqAdapter.patterns.join(', ')}
                                onChange={(e) =>
                                  updateSequenceAdapter(selectedSeqAdapter.id, {
                                    patterns: splitCsv(e.target.value),
                                  })
                                }
                              />
                            </label>

                            <label className="vs-settings-field">
                              <span className="vs-settings-label">Pass names</span>
                              <input
                                type="text"
                                className="vs-input"
                                value={selectedSeqAdapter.passNames.join(', ')}
                                onChange={(e) =>
                                  updateSequenceAdapter(selectedSeqAdapter.id, {
                                    passNames: splitCsv(e.target.value),
                                  })
                                }
                              />
                            </label>

                            <label className="vs-settings-field">
                              <span className="vs-settings-label">Camera file</span>
                              <input
                                type="text"
                                className="vs-input vs-mono"
                                value={selectedSeqAdapter.cameraFile}
                                onChange={(e) =>
                                  updateSequenceAdapter(selectedSeqAdapter.id, {
                                    cameraFile: e.target.value,
                                  })
                                }
                              />
                            </label>

                            <label className="vs-settings-field">
                              <span className="vs-settings-label">Beat-grid file</span>
                              <input
                                type="text"
                                className="vs-input vs-mono"
                                value={selectedSeqAdapter.beatGridFile}
                                onChange={(e) =>
                                  updateSequenceAdapter(selectedSeqAdapter.id, {
                                    beatGridFile: e.target.value,
                                  })
                                }
                              />
                            </label>
                          </div>
                        </div>
                      )}
                    </div>
                  )}
                </div>

                {/* Run-Folder Importers */}
                <div className="vs-settings-subsection">
                  <div className="vs-settings-card-head" style={{ borderBottom: 0, paddingBottom: 0 }}>
                    <h3 className="vs-settings-card-title">Run-folder importers</h3>
                    <button type="button" className="vs-btn" onClick={addRunFolderImporter}>
                      <IconPlus size={14} stroke={1.75} />
                      Add run-folder importer
                    </button>
                  </div>

                  {config.import.runFolderImporters.length === 0 ? (
                    <div className="vs-settings-empty">
                      <span>No run-folder importers configured.</span>
                    </div>
                  ) : (
                    <div className="vs-settings-split">
                      <div
                        className="vs-settings-list"
                        role="listbox"
                        aria-label="Run-folder importers"
                      >
                        {config.import.runFolderImporters.map((importer) => (
                          <button
                            key={importer.id}
                            type="button"
                            role="option"
                            aria-selected={selectedRunImporter?.id === importer.id}
                            className={`vs-settings-row${
                              selectedRunImporter?.id === importer.id ? ' is-selected' : ''
                            }`}
                            onClick={() => setSelectedRunImporterId(importer.id)}
                          >
                            <span className="vs-settings-row-main">
                              <span className="vs-settings-row-title">{importer.name}</span>
                              <span className="vs-settings-row-meta vs-settings-mono">
                                {importer.folderPattern}
                              </span>
                            </span>
                            <span className="vs-settings-row-meta">
                              {importer.manifestFile}
                            </span>
                          </button>
                        ))}
                      </div>

                      {selectedRunImporter && (
                        <div className="vs-settings-card">
                          <div className="vs-settings-card-head">
                            <h4 className="vs-settings-card-title">
                              {selectedRunImporter.name}
                            </h4>
                            <button
                              type="button"
                              className="vs-btn vs-settings-remove-btn"
                              onClick={() => deleteRunFolderImporter(selectedRunImporter.id)}
                            >
                              <IconTrash size={14} stroke={1.75} />
                              Remove
                            </button>
                          </div>

                          <div className="vs-settings-form-grid">
                            <label className="vs-settings-field">
                              <span className="vs-settings-label">Name</span>
                              <input
                                type="text"
                                className="vs-input"
                                value={selectedRunImporter.name}
                                onChange={(e) =>
                                  updateRunFolderImporter(selectedRunImporter.id, {
                                    name: e.target.value,
                                  })
                                }
                              />
                            </label>

                            <label className="vs-settings-field">
                              <span className="vs-settings-label">Folder pattern</span>
                              <input
                                type="text"
                                className="vs-input vs-mono"
                                value={selectedRunImporter.folderPattern}
                                onChange={(e) =>
                                  updateRunFolderImporter(selectedRunImporter.id, {
                                    folderPattern: e.target.value,
                                  })
                                }
                              />
                            </label>

                            <label className="vs-settings-field">
                              <span className="vs-settings-label">Manifest file</span>
                              <input
                                type="text"
                                className="vs-input vs-mono"
                                value={selectedRunImporter.manifestFile}
                                onChange={(e) =>
                                  updateRunFolderImporter(selectedRunImporter.id, {
                                    manifestFile: e.target.value,
                                  })
                                }
                              />
                            </label>

                            <label className="vs-settings-field">
                              <span className="vs-settings-label">Output pattern</span>
                              <input
                                type="text"
                                className="vs-input vs-mono"
                                value={selectedRunImporter.outputPattern}
                                onChange={(e) =>
                                  updateRunFolderImporter(selectedRunImporter.id, {
                                    outputPattern: e.target.value,
                                  })
                                }
                              />
                            </label>
                          </div>

                          <div className="vs-settings-toggle-row">
                            <label className="vs-settings-toggle-label">
                              <input
                                type="checkbox"
                                checked={selectedRunImporter.importReferences}
                                onChange={(e) =>
                                  updateRunFolderImporter(selectedRunImporter.id, {
                                    importReferences: e.target.checked,
                                  })
                                }
                              />
                              <span>Import referenced input files into project library</span>
                            </label>
                          </div>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </>
            )}
          </div>
        </main>
      </div>
    </div>
  );
};

export default SettingsView;
