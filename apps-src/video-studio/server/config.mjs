import fsp from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import {
  AspectRatioSchema,
  ExportPresetSchema,
  FrameRateSchema,
  HttpError,
  SourceTransportKindSchema,
  atomicWriteJson,
  isPathInside,
  resolveContainedPath,
} from './projects.mjs';

// ============================================================================
// Constants & Schemas (mirrors src/shared/schema.ts)
// ============================================================================

export const STUDIO_CONFIG_SCHEMA_VERSION = 'video-studio.config/1';

export const SecretRefSchema = z
  .string()
  .regex(/^Uses secret [A-Za-z0-9_.-]+$/, 'Secret references must follow "Uses secret <NAME>"');

export const StudioProjectConfigSchema = z.object({
  root: z.string().min(1).optional(),
  defaultFps: FrameRateSchema.default(30),
  defaultDestination: z.string().min(1).default('youtube_16x9_1080p'),
  musicLockFileName: z.string().min(1).default('music.lock'),
  sequenceIndexBase: z.number().int().nonnegative().default(1),
  keyframeIndexBase: z.number().int().nonnegative().default(0),
});

export const LibraryConfigSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  root: z.string().min(1),
  readOnly: z.boolean().default(true),
  importMode: z.enum(['copy', 'reference']).default('copy'),
});

export const RenderNodeStatusSchema = z.enum(['online', 'busy', 'offline', 'not_tested']);

export const RenderNodeConfigSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  address: z.string().min(1),
  transportKind: SourceTransportKindSchema.default('http'),
  engines: z.array(z.string().min(1)).default([]),
  concurrency: z.number().int().positive().default(1),
  gpuLabel: z.string().min(1).optional(),
  status: RenderNodeStatusSchema.default('not_tested'),
  authSecretRef: SecretRefSchema.optional(),
});

export const GateConfigSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  stage: z.string().min(1),
  verdictWords: z.array(z.string().min(1)).min(1).default(['Pass', 'Fail']),
  blocks: z.enum(['queue', 'export', 'none']).default('none'),
});

export const DestinationTemplateConfigSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  presetKey: ExportPresetSchema.optional(),
  aspect: AspectRatioSchema,
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  fps: FrameRateSchema.default(30),
  targetLufs: z.number().finite().default(-14),
  lufsTarget: z.number().finite().optional(),
  truePeakDbtp: z.number().finite().default(-1),
  scaleFilter: z.enum(['lanczos', 'bicubic', 'bilinear']).default('lanczos'),
  framingMode: z.enum(['cover', 'contain', 'blurred_fill', 'crop']).default('cover'),
  blurredFill: z.boolean().default(false),
  includeGuidePasses: z.boolean().default(false),
  includeReveal: z.boolean().default(false),
  writeFinishJson: z.boolean().default(false),
  softSubtitles: z.boolean().default(false),
  safeAreaTemplate: z.string().optional(),
  safeZone: z
    .object({
      topPx: z.number().nonnegative(),
      bottomPx: z.number().nonnegative(),
      leftPx: z.number().nonnegative(),
      rightPx: z.number().nonnegative(),
      centered4x5: z.boolean().optional(),
    })
    .optional(),
  template: z.boolean().default(false),
  isTemplate: z.boolean().optional(),
});

export const DeliveryTargetConfigSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  plugin: z.string().min(1),
  verifyAudio: z.boolean().default(true),
  verifyLoudness: z.boolean().default(true),
  authSecretRef: SecretRefSchema.optional(),
});

export const ImportAdapterConfigSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  kind: z.enum(['sequence', 'run-folder']),
  patterns: z.array(z.string().min(1)).default([]),
  passNames: z.array(z.string().min(1)).default([]),
  numberingBase: z.number().int().nonnegative().default(1),
  cameraFile: z.string().optional(),
  beatGridFile: z.string().optional(),
});

export const SlotExtraFieldConfigSchema = z.object({
  key: z.string().min(1),
  label: z.string().min(1),
  type: z.enum(['text', 'number', 'bool', 'enum']).default('text'),
  options: z.array(z.string().min(1)).optional(),
  default: z.unknown().optional(),
  description: z.string().optional(),
});

export const StudioConfigSchema = z.object({
  schemaVersion: z.literal(STUDIO_CONFIG_SCHEMA_VERSION).default(STUDIO_CONFIG_SCHEMA_VERSION),
  project: StudioProjectConfigSchema.default({
    defaultFps: 30,
    defaultDestination: 'youtube_16x9_1080p',
    musicLockFileName: 'music.lock',
    sequenceIndexBase: 1,
    keyframeIndexBase: 0,
  }),
  libraries: z.array(LibraryConfigSchema).default([]),
  renderNodes: z.array(RenderNodeConfigSchema).default([]),
  gates: z.array(GateConfigSchema).default([]),
  slotGates: z.array(GateConfigSchema).default([]),
  slotExtraFields: z.array(SlotExtraFieldConfigSchema).default([]),
  destinations: z.array(DestinationTemplateConfigSchema).default([]),
  deliveryTargets: z.array(DeliveryTargetConfigSchema).default([]),
  importAdapters: z.array(ImportAdapterConfigSchema).default([]),
});

// ============================================================================
// Engine Adapter Manifest Schema
// ============================================================================

export const EngineInputSlotKindSchema = z.enum([
  'reference_image',
  'structure_video',
  'keyframes',
  'prompt_block',
  'audio',
]);

export const EngineInputSlotSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1).optional(),
  kind: EngineInputSlotKindSchema,
  role: z.string().min(1),
  cardinality: z.enum(['single', 'multiple']).default('single'),
  required: z.boolean().default(false),
  accept: z.array(z.string().min(1)).optional(),
  description: z.string().optional(),
});

export const EngineParameterSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1).optional(),
  type: z.enum(['number', 'integer', 'string', 'boolean', 'enum']),
  default: z.unknown(),
  min: z.number().finite().optional(),
  max: z.number().finite().optional(),
  step: z.number().positive().optional(),
  unit: z.string().optional(),
  options: z.array(z.string().min(1)).optional(),
  description: z.string().optional(),
});

export const EngineOutputsSchema = z.object({
  kind: z.enum(['video', 'image', 'audio', 'sequence']),
  mimeTypes: z.array(z.string().min(1)).optional(),
  filenamePattern: z.string().optional(),
});

export const EngineCapabilitiesSchema = z.object({
  progress: z.boolean().default(false),
  eta: z.boolean().default(false),
  thumbnail: z.boolean().default(false),
  liveThumbnail: z.boolean().optional(),
  cancel: z.boolean().default(false),
});

export const EngineTransportSchema = z.object({
  kind: z.enum(['comfyui-workflow', 'http-job-queue', 'custom']),
  workflowTemplatePath: z.string().optional(),
  submitPath: z.string().optional(),
  statusPath: z.string().optional(),
  cancelPath: z.string().optional(),
  resultPath: z.string().optional(),
  pollIntervalMs: z.number().int().positive().default(1500),
  authSecretRef: SecretRefSchema.optional(),
  fieldMappings: z.record(z.string(), z.unknown()).optional(),
});

export const EngineRecipeSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string().optional(),
  params: z.record(z.string(), z.unknown()).default({}),
  inputDefaults: z.record(z.string(), z.unknown()).optional(),
});

export const EngineAdapterManifestSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/, 'Engine id must match ^[a-z0-9][a-z0-9_-]{0,63}$'),
  name: z.string().min(1).max(120),
  version: z.string().min(1),
  description: z.string().optional(),
  inputs: z.array(EngineInputSlotSchema).min(1),
  parameters: z.array(EngineParameterSchema).default([]),
  outputs: EngineOutputsSchema,
  capabilities: EngineCapabilitiesSchema.default({
    progress: false,
    eta: false,
    thumbnail: false,
    cancel: false,
  }),
  transport: EngineTransportSchema,
  recipes: z.array(EngineRecipeSchema).default([]),
});

// ============================================================================
// Built-In Immutable Destination Templates
// ============================================================================

export const DEFAULT_DESTINATION_TEMPLATES = Object.freeze([
  {
    id: 'youtube_16x9_1080p',
    name: '16:9 Master',
    presetKey: 'hero_16x9_master',
    aspect: '16:9',
    width: 1920,
    height: 1080,
    fps: 30,
    targetLufs: -14,
    lufsTarget: -14,
    truePeakDbtp: -1,
    scaleFilter: 'lanczos',
    framingMode: 'cover',
    blurredFill: false,
    includeGuidePasses: false,
    includeReveal: false,
    writeFinishJson: false,
    softSubtitles: true,
    safeAreaTemplate: 'youtube_16x9',
    safeZone: { topPx: 54, bottomPx: 108, leftPx: 96, rightPx: 96 },
    template: true,
    isTemplate: true,
  },
  {
    id: 'hero_16x9_share',
    name: '16:9 Share',
    presetKey: 'hero_16x9_share',
    aspect: '16:9',
    width: 1920,
    height: 1080,
    fps: 30,
    targetLufs: -14,
    lufsTarget: -14,
    truePeakDbtp: -1,
    scaleFilter: 'lanczos',
    framingMode: 'cover',
    blurredFill: false,
    includeGuidePasses: false,
    includeReveal: false,
    writeFinishJson: false,
    softSubtitles: false,
    safeAreaTemplate: 'youtube_16x9',
    safeZone: { topPx: 54, bottomPx: 108, leftPx: 96, rightPx: 96 },
    template: true,
    isTemplate: true,
  },
  {
    id: 'reels_9x16',
    name: '9:16 Vertical',
    presetKey: 'short_' + '9x16_cut',
    aspect: '9:16',
    width: 1080,
    height: 1920,
    fps: 30,
    targetLufs: -14,
    lufsTarget: -14,
    truePeakDbtp: -1,
    scaleFilter: 'lanczos',
    framingMode: 'blurred_fill',
    blurredFill: true,
    includeGuidePasses: false,
    includeReveal: false,
    writeFinishJson: false,
    softSubtitles: false,
    safeAreaTemplate: 'reels_9x16',
    safeZone: { topPx: 285, bottomPx: 285, leftPx: 54, rightPx: 150, centered4x5: true },
    template: true,
    isTemplate: true,
  },
  {
    id: 'reply_4x5',
    name: '4:5 Feed',
    presetKey: 'instagram_4x5_feed',
    aspect: '4:5',
    width: 1080,
    height: 1350,
    fps: 30,
    targetLufs: -16,
    lufsTarget: -16,
    truePeakDbtp: -1,
    scaleFilter: 'lanczos',
    framingMode: 'cover',
    blurredFill: false,
    includeGuidePasses: true,
    includeReveal: true,
    writeFinishJson: true,
    softSubtitles: false,
    safeAreaTemplate: 'instagram_4x5',
    safeZone: { topPx: 80, bottomPx: 110, leftPx: 54, rightPx: 54 },
    template: true,
    isTemplate: true,
  },
  {
    id: 'square_1x1',
    name: '1:1 Square',
    presetKey: 'square_1x1',
    aspect: '1:1',
    width: 1080,
    height: 1080,
    fps: 30,
    targetLufs: -14,
    lufsTarget: -14,
    truePeakDbtp: -1,
    scaleFilter: 'lanczos',
    framingMode: 'cover',
    blurredFill: false,
    includeGuidePasses: false,
    includeReveal: false,
    writeFinishJson: false,
    softSubtitles: false,
    safeAreaTemplate: 'square_1x1',
    safeZone: { topPx: 64, bottomPx: 86, leftPx: 54, rightPx: 54 },
    template: true,
    isTemplate: true,
  },
  {
    id: 'threads_9x16',
    name: 'Threads 9:16',
    presetKey: 'threads_9x16',
    aspect: '9:16',
    width: 1080,
    height: 1920,
    fps: 30,
    targetLufs: -14,
    lufsTarget: -14,
    truePeakDbtp: -1,
    scaleFilter: 'lanczos',
    framingMode: 'cover',
    blurredFill: false,
    includeGuidePasses: false,
    includeReveal: false,
    writeFinishJson: false,
    softSubtitles: false,
    safeAreaTemplate: 'threads_9x16_centered_4x5',
    safeZone: { topPx: 285, bottomPx: 285, leftPx: 54, rightPx: 54, centered4x5: true },
    template: true,
    isTemplate: true,
  },
  {
    id: 'youtube_16x9_4k',
    name: 'YouTube 16:9 4K',
    presetKey: 'youtube_16x9_4k',
    aspect: '16:9',
    width: 3840,
    height: 2160,
    fps: 30,
    targetLufs: -14,
    lufsTarget: -14,
    truePeakDbtp: -1,
    scaleFilter: 'lanczos',
    framingMode: 'cover',
    blurredFill: false,
    includeGuidePasses: false,
    includeReveal: false,
    writeFinishJson: false,
    softSubtitles: true,
    safeAreaTemplate: 'youtube_16x9_4k',
    safeZone: { topPx: 108, bottomPx: 216, leftPx: 192, rightPx: 192 },
    template: true,
    isTemplate: true,
  },
]);

export function createDefaultStudioConfig() {
  return StudioConfigSchema.parse({
    schemaVersion: STUDIO_CONFIG_SCHEMA_VERSION,
    project: {
      defaultFps: 30,
      defaultDestination: 'youtube_16x9_1080p',
      musicLockFileName: 'music.lock',
      sequenceIndexBase: 1,
      keyframeIndexBase: 0,
    },
    libraries: [],
    renderNodes: [],
    gates: [],
    slotGates: [],
    slotExtraFields: [],
    destinations: structuredClone(DEFAULT_DESTINATION_TEMPLATES),
    deliveryTargets: [],
    importAdapters: [],
  });
}

// ============================================================================
// JSON Pointer & Secret Hygiene Helpers
// ============================================================================

export function toJsonPointer(segments) {
  if (!Array.isArray(segments) || segments.length === 0) return '';
  return (
    '/' +
    segments
      .map((s) => String(s).replace(/~/g, '~0').replace(/\//g, '~1'))
      .join('/')
  );
}

const FORBIDDEN_RAW_SECRET_KEY =
  /^(x[_-]?api[_-]?key|api[_-]?key|client[_-]?secret|secret|password|passwd|cookie|credentials|access[_-]?token|refresh[_-]?token|bearer[_-]?token|private[_-]?key|authorization)$/i;

const RAW_SECRET_VALUE_PATTERNS = [
  /^Bearer\s+\S+/i,
  /\bsk-[A-Za-z0-9_-]{16,}/,
  /\bghp_[A-Za-z0-9]{20,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bAI[z]a[0-9A-Za-z_-]{35}\b/,
  /\bglpat-[A-Za-z0-9_-]{20,}\b/,
  /\bhf_[A-Za-z0-9]{20,}\b/,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  /https?:\/\/[^/\s:@]+:[^/\s@]+@/i,
];

export function redactSecrets(input) {
  if (typeof input !== 'string' || !input) return input || '';
  return input
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, '[REDACTED_PEM]')
    .replace(/(https?:\/\/)([^/\s:@]+):([^/\s@]+)@/gi, '$1[REDACTED]@')
    .replace(/(Bearer\s+)\S+/gi, '$1[REDACTED]')
    .replace(/\b(sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|AI[z]a[0-9A-Za-z_-]{35}|glpat-[A-Za-z0-9_-]{20,}|hf_[A-Za-z0-9]{20,})\b/g, '[REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, '[REDACTED_JWT]');
}

const BLOCKED_METADATA_HOSTS = new Set([
  '169.254.169.254',
  '169.254.170.2',
  'metadata.google.internal',
  'metadata.goog',
  'fd00:ec2::254',
  '[fd00:ec2::254]',
]);

export function assertSafeOutboundUrl(rawUrl) {
  let u;
  try {
    u = new URL(String(rawUrl || '').trim());
  } catch {
    throw new HttpError(400, `Invalid outbound URL '${redactSecrets(String(rawUrl || ''))}'`, 'unsafe_url');
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new HttpError(400, `Outbound URL protocol '${u.protocol}' is forbidden; only http: and https: are allowed.`, 'unsafe_url');
  }
  if (u.username || u.password) {
    throw new HttpError(400, 'Outbound URL must not embed credentials (user:pass@).', 'unsafe_url');
  }
  const host = u.hostname.toLowerCase();
  if (BLOCKED_METADATA_HOSTS.has(host) || /^169\.254\.\d{1,3}\.\d{1,3}$/.test(host)) {
    throw new HttpError(403, `Outbound URL host '${host}' is blocked (cloud metadata / link-local).`, 'unsafe_url');
  }
  const port = u.port ? Number(u.port) : u.protocol === 'https:' ? 443 : 80;
  if (port === 7685) {
    throw new HttpError(403, 'Outbound URL port 7685 is reserved and forbidden.', 'unsafe_url');
  }
  return u.toString();
}

export function validateSecretHygiene(value, pathSegments = []) {
  const errors = [];
  if (typeof value === 'string') {
    if (RAW_SECRET_VALUE_PATTERNS.some((re) => re.test(value))) {
      errors.push({
        pointer: toJsonPointer(pathSegments),
        message: 'Raw secret tokens are forbidden; store a reference in "Uses secret <NAME>" format instead.',
      });
    }
    return errors;
  }
  if (Array.isArray(value)) {
    value.forEach((item, idx) => {
      errors.push(...validateSecretHygiene(item, [...pathSegments, idx]));
    });
    return errors;
  }
  if (value && typeof value === 'object') {
    for (const [key, val] of Object.entries(value)) {
      const nextPath = [...pathSegments, key];
      if (/secretref$/i.test(key)) {
        if (typeof val === 'string') {
          if (!SecretRefSchema.safeParse(val).success) {
            errors.push({
              pointer: toJsonPointer(nextPath),
              message: 'Secret references must use the format "Uses secret <NAME>" without raw credentials.',
            });
          }
        } else if (val !== undefined && val !== null) {
          errors.push({
            pointer: toJsonPointer(nextPath),
            message: 'Secret references must be a string in "Uses secret <NAME>" format.',
          });
          errors.push(...validateSecretHygiene(val, nextPath));
        }
        continue;
      }
      if (FORBIDDEN_RAW_SECRET_KEY.test(key)) {
        errors.push({
          pointer: toJsonPointer(nextPath),
          message: `Raw secret field '${key}' is forbidden; use an authSecretRef ("Uses secret <NAME>") instead.`,
        });
        continue;
      }
      if (typeof val === 'string' && RAW_SECRET_VALUE_PATTERNS.some((re) => re.test(val))) {
        errors.push({
          pointer: toJsonPointer(nextPath),
          message: 'Raw secret tokens are forbidden; store a reference in "Uses secret <NAME>" format instead.',
        });
        continue;
      }
      errors.push(...validateSecretHygiene(val, nextPath));
    }
  }
  return errors;
}

// ============================================================================
// Engine Adapter Manifest Validation (JSON-Pointer Errors)
// ============================================================================

export function validateEngineAdapterManifest(raw) {
  const errors = [];

  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      valid: false,
      errors: [{ pointer: '', message: 'Engine adapter manifest must be a JSON object.' }],
    };
  }

  errors.push(...validateSecretHygiene(raw));

  const parsed = EngineAdapterManifestSchema.safeParse(raw);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      errors.push({
        pointer: toJsonPointer(issue.path),
        message: issue.message,
      });
    }
    return { valid: false, errors };
  }

  const manifest = parsed.data;

  // Duplicate input slot IDs
  const seenInputs = new Set();
  manifest.inputs.forEach((slot, idx) => {
    if (seenInputs.has(slot.id)) {
      errors.push({
        pointer: toJsonPointer(['inputs', idx, 'id']),
        message: `Duplicate input slot id '${slot.id}'.`,
      });
    }
    seenInputs.add(slot.id);
  });

  // Parameter semantic validation
  const seenParams = new Set();
  manifest.parameters.forEach((param, idx) => {
    if (seenParams.has(param.id)) {
      errors.push({
        pointer: toJsonPointer(['parameters', idx, 'id']),
        message: `Duplicate parameter id '${param.id}'.`,
      });
    }
    seenParams.add(param.id);

    if (param.type === 'enum') {
      if (!Array.isArray(param.options) || param.options.length === 0) {
        errors.push({
          pointer: toJsonPointer(['parameters', idx, 'options']),
          message: `Enum parameter '${param.id}' must specify a non-empty options array.`,
        });
      } else if (typeof param.default !== 'string' || !param.options.includes(param.default)) {
        errors.push({
          pointer: toJsonPointer(['parameters', idx, 'default']),
          message: `Default value for enum parameter '${param.id}' must be one of its options.`,
        });
      }
    }

    if (param.type === 'number' || param.type === 'integer') {
      if (param.min !== undefined && param.max !== undefined && param.min > param.max) {
        errors.push({
          pointer: toJsonPointer(['parameters', idx, 'min']),
          message: `Parameter '${param.id}' min (${param.min}) must be <= max (${param.max}).`,
        });
      }
      if (typeof param.default !== 'number' || !Number.isFinite(param.default)) {
        errors.push({
          pointer: toJsonPointer(['parameters', idx, 'default']),
          message: `Numeric parameter '${param.id}' requires a finite numeric default.`,
        });
      } else {
        if (param.type === 'integer' && !Number.isInteger(param.default)) {
          errors.push({
            pointer: toJsonPointer(['parameters', idx, 'default']),
            message: `Integer parameter '${param.id}' default must be an integer.`,
          });
        }
        if (param.min !== undefined && param.default < param.min) {
          errors.push({
            pointer: toJsonPointer(['parameters', idx, 'default']),
            message: `Parameter '${param.id}' default (${param.default}) is below min (${param.min}).`,
          });
        }
        if (param.max !== undefined && param.default > param.max) {
          errors.push({
            pointer: toJsonPointer(['parameters', idx, 'default']),
            message: `Parameter '${param.id}' default (${param.default}) exceeds max (${param.max}).`,
          });
        }
      }
    }
  });

  // Duplicate recipe IDs
  const seenRecipes = new Set();
  manifest.recipes.forEach((recipe, idx) => {
    if (seenRecipes.has(recipe.id)) {
      errors.push({
        pointer: toJsonPointer(['recipes', idx, 'id']),
        message: `Duplicate recipe id '${recipe.id}'.`,
      });
    }
    seenRecipes.add(recipe.id);
  });

  if (errors.length > 0) {
    return { valid: false, errors };
  }
  return { valid: true, errors: [], manifest };
}

// ============================================================================
// StudioConfigStore (studio.config.json, ZERO network calls on startup!)
// ============================================================================

const BUILTIN_TEMPLATE_BY_ID = new Map(
  DEFAULT_DESTINATION_TEMPLATES.map((tpl) => [tpl.id, tpl]),
);

function stableStringify(obj) {
  if (obj === null || typeof obj !== 'object') return JSON.stringify(obj);
  if (Array.isArray(obj)) return '[' + obj.map(stableStringify).join(',') + ']';
  const keys = Object.keys(obj).sort();
  return '{' + keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(',') + '}';
}

export class StudioConfigStore {
  constructor({ workspaceDir, configPath = null, env = process.env, nodeProbeFn = null } = {}) {
    this.workspaceDir = path.resolve(workspaceDir || process.cwd());
    this.configPath = configPath
      ? path.resolve(configPath)
      : path.join(this.workspaceDir, 'studio.config.json');
    this.env = env;
    this.nodeProbeFn = nodeProbeFn;
    // Note: ZERO network calls or node auto-detection on construction/startup!
  }

  applyEnvOverrides(config) {
    const out = structuredClone(config);
    if (this.env.VIDEO_STUDIO_PROJECT_ROOT) {
      out.project.root = this.env.VIDEO_STUDIO_PROJECT_ROOT;
    }
    if (this.env.VIDEO_STUDIO_DEFAULT_FPS) {
      const fps = Number(this.env.VIDEO_STUDIO_DEFAULT_FPS);
      if (fps === 24 || fps === 30 || fps === 60) {
        out.project.defaultFps = fps;
      }
    }
    if (this.env.VIDEO_STUDIO_DEFAULT_DESTINATION) {
      out.project.defaultDestination = this.env.VIDEO_STUDIO_DEFAULT_DESTINATION;
    }
    if (this.env.VIDEO_STUDIO_MUSIC_LOCK_FILE) {
      out.project.musicLockFileName = this.env.VIDEO_STUDIO_MUSIC_LOCK_FILE;
    }
    return out;
  }

  normalizeDestination(item, isBuiltin) {
    const parsed = DestinationTemplateConfigSchema.parse(item);
    const lufs = parsed.lufsTarget ?? parsed.targetLufs ?? -14;
    const framingMode = parsed.framingMode || (parsed.blurredFill ? 'blurred_fill' : 'cover');
    const tplFlag = isBuiltin ? true : false;
    return {
      ...parsed,
      targetLufs: lufs,
      lufsTarget: lufs,
      framingMode,
      blurredFill: framingMode === 'blurred_fill' ? true : parsed.blurredFill,
      template: tplFlag,
      isTemplate: tplFlag,
    };
  }

  ensureBuiltinDestinations(destinations = []) {
    const byId = new Map();
    for (const tpl of DEFAULT_DESTINATION_TEMPLATES) {
      byId.set(tpl.id, this.normalizeDestination(structuredClone(tpl), true));
    }
    for (const item of destinations) {
      if (!item?.id) continue;
      if (BUILTIN_TEMPLATE_BY_ID.has(item.id)) continue; // built-in templates are immutable
      byId.set(item.id, this.normalizeDestination(item, false));
    }
    return [...byId.values()];
  }

  async readRawConfig() {
    let raw = null;
    try {
      const text = await fsp.readFile(this.configPath, 'utf8');
      raw = JSON.parse(text);
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        throw new HttpError(500, `Failed to read studio.config.json: ${err.message}`, 'config_read_error');
      }
    }

    const base = raw ? StudioConfigSchema.parse(raw) : createDefaultStudioConfig();
    base.destinations = this.ensureBuiltinDestinations(base.destinations);
    return base;
  }

  async getConfig() {
    const raw = await this.readRawConfig();
    return this.applyEnvOverrides(raw);
  }

  async patchConfig(rawPatch) {
    if (!rawPatch || typeof rawPatch !== 'object' || Array.isArray(rawPatch)) {
      throw new HttpError(400, 'Config patch must be a JSON object', 'validation_error');
    }

    const secretErrors = validateSecretHygiene(rawPatch);
    if (secretErrors.length > 0) {
      throw new HttpError(
        400,
        secretErrors[0].message,
        'secret_not_allowed',
        { errors: secretErrors },
      );
    }

    // Read raw on-disk config WITHOUT env overrides so env vars are never persisted into studio.config.json
    const current = await this.readRawConfig();

    // Enforce immutability of built-in destination templates
    if (Array.isArray(rawPatch.destinations)) {
      const incomingById = new Map(rawPatch.destinations.map((d) => [d?.id, d]));
      for (const tpl of DEFAULT_DESTINATION_TEMPLATES) {
        const incoming = incomingById.get(tpl.id);
        if (!incoming) {
          throw new HttpError(
            403,
            `Destination template '${tpl.id}' is immutable and cannot be removed; duplicate it with a new id instead.`,
            'destination_template_immutable',
            { templateId: tpl.id },
          );
        }
        const normalizedIncoming = DestinationTemplateConfigSchema.safeParse(incoming);
        const normalizedTpl = this.normalizeDestination(tpl, true);
        if (!normalizedIncoming.success) {
          throw new HttpError(
            403,
            `Destination template '${tpl.id}' is immutable; duplicate it with a new id to customize.`,
            'destination_template_immutable',
            { templateId: tpl.id },
          );
        }
        // Fill canonical aliases when older callers omit them so unchanged templates still match
        const hydratedIncoming = {
          ...normalizedIncoming.data,
          lufsTarget: normalizedIncoming.data.lufsTarget ?? normalizedIncoming.data.targetLufs,
          targetLufs: normalizedIncoming.data.targetLufs ?? normalizedIncoming.data.lufsTarget,
          framingMode:
            incoming.framingMode ??
            (normalizedIncoming.data.blurredFill ? 'blurred_fill' : normalizedTpl.framingMode),
          includeGuidePasses: incoming.includeGuidePasses ?? normalizedTpl.includeGuidePasses,
          safeAreaTemplate: incoming.safeAreaTemplate ?? normalizedTpl.safeAreaTemplate,
          isTemplate: incoming.isTemplate ?? normalizedIncoming.data.template,
        };
        if (stableStringify(hydratedIncoming) !== stableStringify(normalizedTpl)) {
          throw new HttpError(
            403,
            `Destination template '${tpl.id}' is immutable; duplicate it with a new id to customize.`,
            'destination_template_immutable',
            { templateId: tpl.id },
          );
        }
      }
    }

    const merged = {
      ...current,
      ...(rawPatch.project ? { project: { ...current.project, ...rawPatch.project } } : {}),
      ...(rawPatch.libraries !== undefined ? { libraries: rawPatch.libraries } : {}),
      ...(rawPatch.renderNodes !== undefined ? { renderNodes: rawPatch.renderNodes } : {}),
      ...(rawPatch.gates !== undefined ? { gates: rawPatch.gates } : {}),
      ...(rawPatch.slotGates !== undefined ? { slotGates: rawPatch.slotGates } : {}),
      ...(rawPatch.slotExtraFields !== undefined ? { slotExtraFields: rawPatch.slotExtraFields } : {}),
      ...(rawPatch.destinations !== undefined ? { destinations: rawPatch.destinations } : {}),
      ...(rawPatch.deliveryTargets !== undefined ? { deliveryTargets: rawPatch.deliveryTargets } : {}),
      ...(rawPatch.importAdapters !== undefined ? { importAdapters: rawPatch.importAdapters } : {}),
    };

    const parsed = StudioConfigSchema.safeParse(merged);
    if (!parsed.success) {
      throw new HttpError(400, 'Invalid studio config patch', 'validation_error', parsed.error.flatten());
    }

    const next = parsed.data;
    next.destinations = this.ensureBuiltinDestinations(next.destinations);
    await atomicWriteJson(this.configPath, next);
    return this.applyEnvOverrides(next);
  }

  async testRenderNode(nodeId) {
    // Read raw on-disk config WITHOUT env overrides before persisting status updates
    const rawConfig = await this.readRawConfig();
    const idx = rawConfig.renderNodes.findIndex((n) => n.id === nodeId);
    if (idx < 0) {
      throw new HttpError(404, `Render node '${nodeId}' not found.`, 'node_not_found');
    }
    const node = rawConfig.renderNodes[idx];

    let status = 'offline';
    let reachable = false;
    let message = `Render node '${node.name}' at ${redactSecrets(node.address)} is offline or unreachable.`;

    if (typeof this.nodeProbeFn === 'function') {
      try {
        const res = await this.nodeProbeFn(node);
        status = res?.status || (res?.reachable ? 'online' : 'offline');
        reachable = Boolean(res?.reachable ?? (status === 'online' || status === 'busy'));
        message =
          res?.message ||
          (reachable
            ? `Render node '${node.name}' is ${status} and ready at ${redactSecrets(node.address)}.`
            : `Render node '${node.name}' at ${redactSecrets(node.address)} is offline or unreachable.`);
      } catch (err) {
        status = 'offline';
        reachable = false;
        message = `Render node '${node.name}' at ${redactSecrets(node.address)} failed check: ${redactSecrets(err?.message || 'unreachable')}.`;
      }
    } else if (node.transportKind === 'handle') {
      status = 'online';
      reachable = true;
      message = `Render node '${node.name}' receives push events via open handle (${node.address}) with zero polling.`;
    } else if (node.transportKind === 'local') {
      const localTarget = path.resolve(String(node.address || '').replace(/^(local|file):\/\//i, ''));
      const allowedRoots = [
        this.workspaceDir,
        ...(rawConfig.libraries || []).map((lib) => path.resolve(lib.root)),
      ];
      const inAllowedRoot = allowedRoots.some((root) => isPathInside(root, localTarget));
      if (!inAllowedRoot) {
        status = 'offline';
        reachable = false;
        message = `Local render path '${node.name}' is outside allowed workspace and library roots.`;
      } else {
        try {
          const realTarget = await fsp.realpath(localTarget);
          const realAllowed = await Promise.all(
            allowedRoots.map((r) => fsp.realpath(r).catch(() => r)),
          );
          if (!realAllowed.some((r) => isPathInside(r, realTarget))) {
            status = 'offline';
            reachable = false;
            message = `Local render path '${node.name}' symlink escapes allowed workspace and library roots.`;
          } else {
            await fsp.access(realTarget);
            status = 'online';
            reachable = true;
            message = `Local render path '${node.name}' at ${localTarget} is accessible.`;
          }
        } catch {
          status = 'offline';
          reachable = false;
          message = `Local render path '${node.name}' at ${localTarget} is not accessible.`;
        }
      }
    } else if (node.transportKind === 'mesh' && /^mesh:\/\//i.test(String(node.address || ''))) {
      status = 'offline';
      reachable = false;
      message = `Mesh peer '${node.name}' at ${node.address} requires an active mesh resolver.`;
    } else {
      try {
        const safeUrl = assertSafeOutboundUrl(node.address);
        const res = await fetch(safeUrl, {
          method: 'GET',
          redirect: 'manual',
          signal: AbortSignal.timeout(2000),
        });
        if (res.ok || (res.status >= 200 && res.status < 500)) {
          status = 'online';
          reachable = true;
          message = `Render node '${node.name}' responded with HTTP ${res.status} at ${redactSecrets(node.address)}.`;
        } else {
          status = 'offline';
          reachable = false;
          message = `Render node '${node.name}' returned HTTP ${res.status} at ${redactSecrets(node.address)}.`;
        }
      } catch (err) {
        status = 'offline';
        reachable = false;
        if (err instanceof HttpError && err.code === 'unsafe_url') {
          message = `Render node '${node.name}' rejected: ${err.message}`;
        } else {
          message = `Render node '${node.name}' at ${redactSecrets(node.address)} is offline or unreachable.`;
        }
      }
    }

    // Ensure 1 clear sentence
    const cleanMessage = String(message).replace(/\s+/g, ' ').trim();
    const updatedNodes = rawConfig.renderNodes.map((n, i) =>
      i === idx ? { ...n, status } : n,
    );
    const saved = { ...rawConfig, renderNodes: updatedNodes };
    await atomicWriteJson(this.configPath, saved);

    return {
      ok: true,
      nodeId: node.id,
      name: node.name,
      address: node.address,
      status,
      reachable,
      message: cleanMessage,
    };
  }
}

// ============================================================================
// EngineAdapterRegistry (engines/<id>.json)
// ============================================================================

export class EngineAdapterRegistry {
  constructor({ workspaceDir, enginesDir = null } = {}) {
    this.workspaceDir = path.resolve(workspaceDir || process.cwd());
    this.enginesDir = enginesDir
      ? path.resolve(enginesDir)
      : path.join(this.workspaceDir, 'engines');
  }

  async listEngines() {
    let entries;
    try {
      entries = await fsp.readdir(this.enginesDir, { withFileTypes: true });
    } catch (err) {
      if (err?.code === 'ENOENT') return [];
      throw err;
    }
    const manifests = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      try {
        const raw = JSON.parse(await fsp.readFile(path.join(this.enginesDir, entry.name), 'utf8'));
        const checked = validateEngineAdapterManifest(raw);
        if (checked.valid) manifests.push(checked.manifest);
      } catch {
        // skip invalid json files
      }
    }
    manifests.sort((a, b) => a.id.localeCompare(b.id));
    return manifests;
  }

  async getEngine(id) {
    if (!id || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(id)) {
      throw new HttpError(400, `Invalid engine id '${id}'`, 'invalid_engine_id');
    }
    const filePath = await resolveContainedPath(this.enginesDir, `${id}.json`);
    try {
      const raw = JSON.parse(await fsp.readFile(filePath, 'utf8'));
      const checked = validateEngineAdapterManifest(raw);
      if (!checked.valid) {
        throw new HttpError(500, `Stored engine manifest '${id}' is invalid`, 'invalid_manifest', {
          errors: checked.errors,
        });
      }
      return checked.manifest;
    } catch (err) {
      if (err instanceof HttpError) throw err;
      if (err?.code === 'ENOENT') {
        throw new HttpError(404, `Engine adapter '${id}' not found`, 'engine_not_found');
      }
      throw err;
    }
  }

  validateManifest(rawManifest) {
    return validateEngineAdapterManifest(rawManifest);
  }

  async registerEngine(rawManifest) {
    const checked = validateEngineAdapterManifest(rawManifest);
    if (!checked.valid) {
      throw new HttpError(
        400,
        `Invalid engine adapter manifest (${checked.errors.length} error(s))`,
        'manifest_validation_error',
        { valid: false, errors: checked.errors },
      );
    }
    const manifest = checked.manifest;
    await fsp.mkdir(this.enginesDir, { recursive: true });
    const filePath = await resolveContainedPath(this.enginesDir, `${manifest.id}.json`);
    await atomicWriteJson(filePath, manifest);
    return manifest;
  }

  async listRecipes(engineId) {
    const manifest = await this.getEngine(engineId);
    return manifest.recipes || [];
  }

  async upsertRecipe(engineId, rawRecipe) {
    const secretErrors = validateSecretHygiene(rawRecipe);
    if (secretErrors.length > 0) {
      throw new HttpError(400, secretErrors[0].message, 'secret_not_allowed', {
        errors: secretErrors,
      });
    }
    const parsed = EngineRecipeSchema.safeParse(rawRecipe);
    if (!parsed.success) {
      throw new HttpError(400, 'Invalid recipe payload', 'validation_error', parsed.error.flatten());
    }
    const recipe = parsed.data;
    const manifest = await this.getEngine(engineId);
    const existingIdx = manifest.recipes.findIndex((r) => r.id === recipe.id);
    if (existingIdx >= 0) {
      manifest.recipes[existingIdx] = recipe;
    } else {
      manifest.recipes.push(recipe);
    }
    const filePath = await resolveContainedPath(this.enginesDir, `${manifest.id}.json`);
    await atomicWriteJson(filePath, manifest);
    return { recipe, manifest };
  }
}
