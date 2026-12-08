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
  /** The server now keeps projects in a different folder; the project list must be read again. */
  onProjectsFolderChanged?: () => void;
  className?: string;
}

/** Where the server keeps projects right now, and whether a launch flag pinned it. */
export interface ProjectsFolderState {
  path: string;
  pinned: boolean;
}

export function projectsFolderFromResponse(raw: Record<string, unknown> | null | undefined): ProjectsFolderState | null {
  return raw && typeof raw.projectsDir === 'string' && raw.projectsDir
    ? { path: raw.projectsDir, pinned: raw.projectsDirPinned === true }
    : null;
}

// ============================================================================
// Pure Adapter Manifest Validation & Capability Helpers (Tested in unit suite)
// ============================================================================

export const CAPABILITY_LABELS: Record<string, string> = {
  progress: 'Progress updates',
  eta: 'Estimated time remaining',
  thumbnail: 'Live thumbnails',
  cancel: 'Cancel running job',
  streamingPreview: 'Streaming preview',
  batch: 'Batch execution',
  seedControl: 'Deterministic seed control',
};

export function parseSecretName(raw?: string): string | undefined {
  if (!raw || !raw.trim()) return undefined;
  return raw.trim().replace(/^Uses secret\s+/i, '').trim() || undefined;
}

export function formatSecretRef(name?: string): string | undefined {
  const clean = parseSecretName(name);
  return clean ? `Uses secret ${clean}` : undefined;
}

export function getManifestAdapterType(manifest: EngineManifest): string {
  return manifest.adapterType || manifest.transport?.kind || manifest.transport?.type || 'custom';
}

export function getManifestParamsEntries(manifest: EngineManifest): Array<[string, EngineParamDef]> {
  if (manifest.params && Object.keys(manifest.params).length > 0) {
    return Object.entries(manifest.params);
  }
  if (Array.isArray(manifest.parameters)) {
    return manifest.parameters.map((p, idx) => [p.id || `param_${idx}`, p]);
  }
  return [];
}

export function getManifestOutputs(manifest: EngineManifest): EngineOutputDef[] {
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

export const SAFE_AREA_TEMPLATE_OPTIONS: ReadonlyArray<{ value: string; label: string }> = [
  { value: 'standard-16x9', label: '16:9 standard' },
  { value: 'vertical-9x16', label: '9:16 social' },
  { value: 'centered-4x5-in-9x16', label: '9:16 centered 4:5' },
  { value: 'feed-4x5', label: '4:5 feed' },
  { value: 'square-1x1', label: '1:1 square' },
  { value: 'none', label: 'None' },
];

export function normalizeSafeAreaOptionValue(raw: string | undefined, aspect: string): string {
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

export function escapeJsonPointer(segment: string): string {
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

export function normalizeEngineEntry(item: EngineManifest | EngineEntry): EngineEntry {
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

export function splitCsv(value: string): string[] {
  return value
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

export function makeLocalId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

// ============================================================================
// Reusable Subcomponents (Secret Reference Row & Engine Manifest Detail)
// ============================================================================
