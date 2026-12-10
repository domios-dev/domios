import fs from 'node:fs/promises';
import path from 'node:path';
import { resolveDataRoot } from '../src/cli/data-root.mjs';
import { z } from 'zod';
import type { StudioConfig } from '../src/shared/contract';
import { DEFAULT_LANE_CACHE_BYTES } from '../src/domains/render/core/lane-buffer-cache';
import { atomicWriteFile } from './atomic-write';

export const DEFAULT_PROJECTS_ROOT = './projects';

export class ConfigValidationError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'ConfigValidationError';
    this.code = code;
  }
}

export const studioConfigFileSchema = z
  .object({
    projectsRoot: z.string().min(1).optional(),
    renderRoot: z.string().min(1).optional(),
    sampleRate: z.number().int().min(8000).max(384000).optional(),
    autosaveIdleSec: z.number().min(0).max(86400).optional(),
    renderKeep: z.number().int().min(0).max(1000).optional(),
    undoRetention: z.number().int().min(1).max(10000).optional(),
    cache: z.object({ laneBytes: z.number().int().nonnegative().optional() }).strict().optional(),
    renders: z.object({ keepUnpinned: z.number().int().min(0).max(1000).optional() }).strict().optional(),
    ffmpegPath: z.string().min(1).nullable().optional(),
    browserPath: z.string().min(1).nullable().optional(),
  })
  .strict();

export const studioConfigSchema = z.object({
  workspaceDir: z.string(),
  projectsRoot: z.string(),
  renderRoot: z.string(),
  sampleRate: z.number().int().min(8000).max(384000),
  autosaveIdleSec: z.number().min(0).max(86400),
  renderKeep: z.number().int().min(0).max(1000),
  undoRetention: z.number().int().min(1).max(10000).optional(),
  cache: z.object({ laneBytes: z.number().int().nonnegative() }),
  ffmpegPath: z.string().nullable(),
  browserPath: z.string().nullable(),
});

export function defaultUserWorkspaceDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  return resolveDataRoot(env, platform);
}

export function parseWorkspaceArg(
  argv: string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): string {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--workspace' && i + 1 < argv.length && argv[i + 1]) {
      return path.resolve(cwd, argv[i + 1]);
    }
    if (arg.startsWith('--workspace=')) {
      const value = arg.slice('--workspace='.length);
      if (value) return path.resolve(cwd, value);
    }
  }
  if (env.AUS_WORKSPACE && env.AUS_WORKSPACE.trim()) {
    return path.resolve(cwd, env.AUS_WORKSPACE.trim());
  }
  return defaultUserWorkspaceDir(env);
}

export interface LoadedConfig {
  config: StudioConfig;
  configPath: string;
  configExists: boolean;
  configValid: boolean;
  configError?: string;
  /** Raw projectsRoot value configured in aus.config.json (or './projects' when unset). */
  rawProjectsRoot?: string;
}

export function defaultConfig(workspaceDir: string): StudioConfig {
  const absWorkspace = path.resolve(workspaceDir);
  return {
    workspaceDir: absWorkspace,
    projectsRoot: path.join(absWorkspace, 'projects'),
    renderRoot: path.join(absWorkspace, 'renders'),
    sampleRate: 48000,
    autosaveIdleSec: 2,
    renderKeep: 2,
    undoRetention: 200,
    cache: { laneBytes: DEFAULT_LANE_CACHE_BYTES },
    ffmpegPath: null,
    browserPath: null,
  };
}

export async function loadConfig(workspaceDir: string): Promise<LoadedConfig> {
  const absWorkspace = path.resolve(workspaceDir);
  const configPath = path.join(absWorkspace, 'aus.config.json');
  const defaults = defaultConfig(absWorkspace);

  let rawText: string;
  try {
    rawText = await fs.readFile(configPath, 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      return {
        config: defaults,
        configPath,
        configExists: false,
        configValid: true,
        rawProjectsRoot: DEFAULT_PROJECTS_ROOT,
      };
    }
    return {
      config: defaults,
      configPath,
      configExists: true,
      configValid: false,
      configError: `Failed to read config: ${(err as Error).message}`,
      rawProjectsRoot: DEFAULT_PROJECTS_ROOT,
    };
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch (err) {
    return {
      config: defaults,
      configPath,
      configExists: true,
      configValid: false,
      configError: `Invalid JSON in aus.config.json: ${(err as Error).message}`,
      rawProjectsRoot: DEFAULT_PROJECTS_ROOT,
    };
  }

  const parsed = studioConfigFileSchema.safeParse(parsedJson);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    const where = first?.path?.length ? `${first.path.join('.')}: ` : '';
    return {
      config: defaults,
      configPath,
      configExists: true,
      configValid: false,
      configError: `Invalid aus.config.json (${where}${first?.message ?? 'schema mismatch'})`,
      rawProjectsRoot: DEFAULT_PROJECTS_ROOT,
    };
  }

  const data = parsed.data;
  const trimmedProjectsRoot = data.projectsRoot?.trim() || '';
  const rawProjectsRoot = trimmedProjectsRoot || DEFAULT_PROJECTS_ROOT;
  const projectsRoot = trimmedProjectsRoot
    ? path.resolve(absWorkspace, trimmedProjectsRoot)
    : defaults.projectsRoot;
  const renderRoot = data.renderRoot
    ? path.resolve(absWorkspace, data.renderRoot)
    : defaults.renderRoot;

  return {
    config: {
      workspaceDir: absWorkspace,
      projectsRoot,
      renderRoot,
      sampleRate: data.sampleRate ?? defaults.sampleRate,
      autosaveIdleSec: data.autosaveIdleSec ?? defaults.autosaveIdleSec,
      renderKeep: data.renders?.keepUnpinned ?? data.renderKeep ?? defaults.renderKeep,
      undoRetention: data.undoRetention ?? defaults.undoRetention,
      cache: { laneBytes: data.cache?.laneBytes ?? defaults.cache.laneBytes },
      ffmpegPath: data.ffmpegPath === undefined ? defaults.ffmpegPath : data.ffmpegPath,
      browserPath: data.browserPath === undefined ? defaults.browserPath : data.browserPath,
    },
    configPath,
    configExists: true,
    configValid: true,
    rawProjectsRoot,
  };
}

export function normalizeProjectsRootInput(raw: string | null): string {
  if (raw === null) return DEFAULT_PROJECTS_ROOT;
  if (raw.includes('\0')) {
    throw new ConfigValidationError('invalid_request', 'Projects folder path cannot contain null bytes.');
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : DEFAULT_PROJECTS_ROOT;
}

/**
 * Atomically update `projectsRoot` in `aus.config.json`, preserving all unrelated keys
 * and refusing to overwrite an unreadable or schema-invalid config file.
 */
export async function saveProjectsRootConfig(configPath: string, rawProjectsRoot: string): Promise<string> {
  const normalized = normalizeProjectsRootInput(rawProjectsRoot);
  let existing: z.infer<typeof studioConfigFileSchema> = {};

  try {
    const rawText = await fs.readFile(configPath, 'utf8');
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawText);
    } catch (err) {
      throw new ConfigValidationError('invalid_config', `Invalid JSON in aus.config.json: ${(err as Error).message}`);
    }
    const parsed = studioConfigFileSchema.safeParse(parsedJson);
    if (!parsed.success) {
      const first = parsed.error.issues[0];
      const where = first?.path?.length ? `${first.path.join('.')}: ` : '';
      throw new ConfigValidationError(
        'invalid_config',
        `Invalid aus.config.json (${where}${first?.message ?? 'schema mismatch'})`,
      );
    }
    existing = parsed.data;
  } catch (err) {
    if (err instanceof ConfigValidationError) throw err;
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new ConfigValidationError('invalid_config', `Failed to read config: ${(err as Error).message}`);
    }
  }

  const next = studioConfigFileSchema.parse({
    ...existing,
    projectsRoot: normalized,
  });
  await atomicWriteFile(configPath, `${JSON.stringify(next, null, 2)}\n`);
  return normalized;
}
