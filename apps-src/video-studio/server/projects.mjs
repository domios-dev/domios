import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { parseSync as parseSubtitleSync, stringifySync as stringifySubtitleSync } from 'subtitle';

import {
  PROJECT_SCHEMA_VERSION,
  ProjectSlugSchema,
  ASPECT_RATIO_DIMENSIONS
} from './project-base-schema.mjs';
import {
  ProjectStateSchema,
  CreateProjectRequestSchema
} from './project-state-schema.mjs';

export * from './project-base-schema.mjs';
export * from './project-state-schema.mjs';

// ============================================================================
// ULID Generator (Zero-Dependency, Lexicographically Sortable)
// ============================================================================

const ULID_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

export function generateUlid(nowMs = Date.now()) {
  let t = Math.max(0, Math.floor(nowMs));
  let timeChars = '';
  for (let i = 0; i < 10; i++) {
    timeChars = ULID_ALPHABET[t % 32] + timeChars;
    t = Math.floor(t / 32);
  }
  const bytes = crypto.randomBytes(10);
  let randChars = '';
  let bits = 0;
  let value = 0;
  for (let i = 0; i < bytes.length; i++) {
    value = (value << 8) | bytes[i];
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      randChars += ULID_ALPHABET[(value >>> bits) & 31];
    }
  }
  return (timeChars + randChars).slice(0, 26);
}

// ============================================================================
// Security & Path Containment
// ============================================================================

export class HttpError extends Error {
  constructor(status, message, code = 'error', details = undefined) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

const IS_WINDOWS = process.platform === 'win32';

function normalizeForPrefixCompare(p) {
  const resolved = path.resolve(p);
  return IS_WINDOWS ? resolved.toLowerCase() : resolved;
}

export function isPathInside(baseDir, candidatePath) {
  const normBase = normalizeForPrefixCompare(baseDir);
  const normTarget = normalizeForPrefixCompare(candidatePath);
  if (normTarget === normBase) return true;
  const sep = normBase.endsWith(path.sep) ? '' : path.sep;
  return normTarget.startsWith(normBase + sep);
}

/**
 * Validates that a relative path segment list does not contain traversal,
 * absolute paths, Windows drive letters, null bytes, or symlink escapes.
 */
export async function resolveContainedPath(baseDir, ...segments) {
  const resolvedBase = path.resolve(baseDir);
  const cleanSegments = [];

  for (const rawSeg of segments) {
    if (typeof rawSeg !== 'string' || rawSeg.length === 0) {
      throw new HttpError(400, 'Invalid empty path segment', 'invalid_path');
    }
    if (rawSeg.includes('\0')) {
      throw new HttpError(400, 'Null byte in path is forbidden', 'path_traversal');
    }
    const normalized = rawSeg.replace(/\\/g, '/');
    if (
      normalized.startsWith('/') ||
      path.isAbsolute(rawSeg) ||
      /^[a-zA-Z]:/.test(normalized)
    ) {
      throw new HttpError(403, 'Absolute paths are forbidden', 'path_traversal');
    }
    const parts = normalized.split('/');
    for (const part of parts) {
      if (part === '..') {
        throw new HttpError(403, 'Path traversal ("..") is forbidden', 'path_traversal');
      }
      if (part === '' || part === '.') continue;
      cleanSegments.push(part);
    }
  }

  const candidate = path.resolve(resolvedBase, ...cleanSegments);
  if (!isPathInside(resolvedBase, candidate)) {
    throw new HttpError(403, 'Path escapes allowed root directory', 'path_traversal');
  }

  let realBase = null;
  try {
    realBase = await fs.realpath(resolvedBase);
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }

  if (realBase !== null) {
    let probe = candidate;
    while (isPathInside(resolvedBase, probe)) {
      try {
        const realProbe = await fs.realpath(probe);
        if (!isPathInside(realBase, realProbe)) {
          throw new HttpError(403, 'Symlink escapes allowed workspace root', 'symlink_escape');
        }
        break;
      } catch (err) {
        if (err instanceof HttpError) throw err;
        if (err && err.code === 'ENOENT') {
          if (normalizeForPrefixCompare(probe) === normalizeForPrefixCompare(resolvedBase)) {
            break;
          }
          const parent = path.dirname(probe);
          if (parent === probe) break;
          probe = parent;
          continue;
        }
        throw err;
      }
    }
  }

  return candidate;
}

export function assertValidSlug(slug) {
  if (typeof slug !== 'string' || slug.includes('..') || slug.includes('/') || slug.includes('\\') || slug.includes('\0')) {
    throw new HttpError(400, 'Invalid project slug', 'invalid_slug');
  }
  const parsed = ProjectSlugSchema.safeParse(slug);
  if (!parsed.success) {
    throw new HttpError(400, 'Invalid project slug format', 'invalid_slug', parsed.error.flatten());
  }
  return parsed.data;
}

export function sanitizeFilename(name, fallback = 'asset.bin') {
  const base = path.basename(String(name || fallback)).replace(/[\x00-\x1f<>:"/\\|?*]+/g, '_');
  const trimmed = base.replace(/^\.+/, '').trim();
  if (!trimmed || trimmed === '.' || trimmed === '..') {
    return fallback;
  }
  return trimmed.slice(0, 180);
}

// ============================================================================
// Atomic File IO & Per-Slug Serialization
// ============================================================================

const slugLocks = new Map();

export async function withSlugLock(slug, fn) {
  const prev = slugLocks.get(slug) ?? Promise.resolve();
  let release;
  const next = new Promise((resolve) => {
    release = resolve;
  });
  const chained = prev.then(() => next);
  slugLocks.set(slug, chained);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (slugLocks.get(slug) === chained) {
      slugLocks.delete(slug);
    }
  }
}

export async function atomicWriteFile(filePath, data) {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });
  const tmpName = `${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  const tmpPath = path.join(dir, tmpName);
  const handle = await fs.open(tmpPath, 'w');
  try {
    await handle.writeFile(data);
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await fs.rename(tmpPath, filePath);
  } catch (err) {
    if (IS_WINDOWS && (err?.code === 'EPERM' || err?.code === 'EBUSY')) {
      await new Promise((r) => setTimeout(r, 25));
      await fs.rename(tmpPath, filePath);
    } else {
      await fs.rm(tmpPath, { force: true }).catch(() => {});
      throw err;
    }
  }
}

export async function atomicWriteJson(filePath, obj) {
  const text = JSON.stringify(obj, null, 2) + '\n';
  await atomicWriteFile(filePath, text);
}

// ============================================================================
// Project Defaults & Store
// ============================================================================

export function createEmptyProjectState(params) {
  const now = params.nowIso ?? new Date().toISOString();
  const aspectRatio = params.aspectRatio ?? '16:9';
  const dimensions = ASPECT_RATIO_DIMENSIONS[aspectRatio] ?? { width: 1920, height: 1080 };

  return ProjectStateSchema.parse({
    schemaVersion: PROJECT_SCHEMA_VERSION,
    metadata: {
      slug: params.slug,
      title: params.title,
      description: params.description ?? '',
      revision: 0,
      fps: params.fps ?? 30,
      canvas: {
        width: dimensions.width,
        height: dimensions.height,
        aspectRatio,
        backgroundColor: '#0b0f17',
      },
      durationSec: 60,
      theme: params.theme ?? 'dark',
      containerTags: {
        title: params.title,
        creator: 'Domios Studio',
        year: now.slice(0, 4),
        copyright: `Copyright ${now.slice(0, 4)} Domios`,
      },
      createdAt: now,
      updatedAt: now,
    },
    mediaBin: [],
    timeline: {
      snapEnabled: true,
      snapThresholdPx: 8,
      snapThresholdSec: 0.15,
      rippleEnabled: false,
      zoomPxPerSec: 80,
      tracks: [
        { id: 'trk_video_1', kind: 'video', name: 'Main Video', order: 0, visible: true, muted: false, solo: false, locked: false, heightPx: 68 },
        { id: 'trk_scene3d_1', kind: 'scene3d', name: '3D / HTML Scenes', order: 1, visible: true, muted: false, solo: false, locked: false, heightPx: 68 },
        { id: 'trk_overlay_1', kind: 'overlay', name: 'Overlays & Titles', order: 2, visible: true, muted: false, solo: false, locked: false, heightPx: 56 },
        { id: 'trk_caption_1', kind: 'caption', name: 'Captions', order: 3, visible: true, muted: false, solo: false, locked: false, heightPx: 48 },
        { id: 'trk_audio_1', kind: 'audio', name: 'Music & Voiceover', order: 4, visible: true, muted: false, solo: false, locked: false, heightPx: 64 },
      ],
      clips: [],
      effectRegions: [],
    },
    captions: {
      activeTrackId: 'cap_en',
      tracks: [
        {
          id: 'cap_en',
          language: 'en',
          label: 'English',
          cues: [],
        },
      ],
    },
  });
}

export const PROJECT_SUBDIRS = [
  'media',
  'media/feedback',
  'sources',
  'sources/generated',
  'sources/camera',
  'scenes',
  'overlays',
  'captions',
  'thumbs',
  'waveforms',
  'renders',
];

/** The projects folder a studio config names (`project.root`), relative to the workspace; the default when unset. */
export function projectsDirFromConfig(workspaceDir, config) {
  const root = typeof config?.project?.root === 'string' ? config.project.root.trim() : '';
  return path.resolve(workspaceDir, root || 'projects');
}

export class ProjectStore {
  constructor({ workspaceDir, projectsDir, resolveProjectsDir }) {
    this.workspaceDir = path.resolve(workspaceDir);
    this.projectsDir = path.resolve(projectsDir ?? path.join(this.workspaceDir, 'projects'));
    // When set, the folder follows the studio config instead of a launch-time path.
    this.resolveProjectsDir = resolveProjectsDir ?? null;
    this.rootResolved = false;
  }

  /** The config changed: the next read resolves the projects folder again. */
  invalidateRoot() {
    this.rootResolved = false;
  }

  /** The projects folder in use, without creating it. */
  async currentProjectsDir() {
    if (this.resolveProjectsDir && !this.rootResolved) {
      this.projectsDir = path.resolve(await this.resolveProjectsDir());
      this.rootResolved = true;
    }
    return this.projectsDir;
  }

  async ensureRoot() {
    await fs.mkdir(await this.currentProjectsDir(), { recursive: true });
  }

  async getProjectDir(slug) {
    const validSlug = assertValidSlug(slug);
    await this.ensureRoot();
    return resolveContainedPath(this.projectsDir, validSlug);
  }

  async getProjectJsonPath(slug) {
    const dir = await this.getProjectDir(slug);
    return resolveContainedPath(dir, 'project.json');
  }

  async ensureProjectDirs(slug) {
    const dir = await this.getProjectDir(slug);
    await fs.mkdir(dir, { recursive: true });
    for (const sub of PROJECT_SUBDIRS) {
      await fs.mkdir(path.join(dir, sub), { recursive: true });
    }
    return dir;
  }

  async listProjects() {
    await this.ensureRoot();
    const entries = await fs.readdir(this.projectsDir, { withFileTypes: true });
    const summaries = [];

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const slugCheck = ProjectSlugSchema.safeParse(entry.name);
      if (!slugCheck.success) continue;
      try {
        const project = await this.getProject(entry.name);
        summaries.push({
          slug: project.metadata.slug,
          title: project.metadata.title,
          updatedAt: project.metadata.updatedAt,
          durationSec: project.metadata.durationSec,
          aspectRatio: project.metadata.canvas.aspectRatio,
          revision: project.metadata.revision,
          // Absolute folder, so the switcher can show it in the file manager.
          dir: await this.getProjectDir(entry.name),
        });
      } catch {
        // Ignore directories without valid project.json
      }
    }

    const isStressSlug = (slug) => slug === 'stress-5min' || String(slug || '').startsWith('stress-');
    summaries.sort((a, b) => {
      const aStress = isStressSlug(a.slug);
      const bStress = isStressSlug(b.slug);
      if (aStress !== bStress) return aStress ? 1 : -1;
      return b.updatedAt.localeCompare(a.updatedAt);
    });
    return summaries;
  }

  async getProject(slug) {
    const jsonPath = await this.getProjectJsonPath(slug);
    let rawText;
    try {
      rawText = await fs.readFile(jsonPath, 'utf8');
    } catch (err) {
      if (err?.code === 'ENOENT') {
        throw new HttpError(404, `Project '${slug}' not found`, 'project_not_found');
      }
      throw err;
    }
    let parsedJson;
    try {
      parsedJson = JSON.parse(rawText);
    } catch (err) {
      throw new HttpError(500, `Corrupt project.json for '${slug}'`, 'corrupt_project', err.message);
    }
    const validated = ProjectStateSchema.safeParse(parsedJson);
    if (!validated.success) {
      throw new HttpError(500, `Invalid project.json schema for '${slug}'`, 'invalid_project_schema', validated.error.flatten());
    }
    return validated.data;
  }

  async createProject(rawInput) {
    const parsed = CreateProjectRequestSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new HttpError(400, 'Invalid create project payload', 'validation_error', parsed.error.flatten());
    }
    const { slug } = parsed.data;
    return withSlugLock(slug, async () => {
      const jsonPath = await this.getProjectJsonPath(slug);
      try {
        await fs.access(jsonPath);
        throw new HttpError(409, `Project '${slug}' already exists`, 'project_exists');
      } catch (err) {
        if (err instanceof HttpError) throw err;
        if (err?.code !== 'ENOENT') throw err;
      }

      await this.ensureProjectDirs(slug);
      const project = createEmptyProjectState(parsed.data);
      await atomicWriteJson(jsonPath, project);
      return project;
    });
  }

  async duplicateProject(sourceSlug, { newSlug, title }) {
    const srcSlug = assertValidSlug(sourceSlug);
    const dstSlug = assertValidSlug(newSlug);
    if (srcSlug === dstSlug) {
      throw new HttpError(400, 'Destination slug must differ from source slug', 'validation_error');
    }
    const srcDir = await this.getProjectDir(srcSlug);
    const dstDir = await this.getProjectDir(dstSlug);
    const [firstLock, secondLock] = [srcSlug, dstSlug].sort();

    return withSlugLock(firstLock, () =>
      withSlugLock(secondLock, async () => {
        const srcProject = await this.getProject(srcSlug);
        try {
          await fs.access(dstDir);
          throw new HttpError(409, `Project '${dstSlug}' already exists`, 'project_exists');
        } catch (err) {
          if (err instanceof HttpError) throw err;
          if (err?.code !== 'ENOENT') throw err;
        }

        await fs.cp(srcDir, dstDir, {
          recursive: true,
          filter: (srcPath) => {
            const rel = path.relative(srcDir, srcPath).replace(/\\/g, '/');
            if (!rel) return true;
            if (rel === 'renders' || rel.startsWith('renders/')) return false;
            if (rel === 'exports' || rel.startsWith('exports/')) return false;
            const base = path.basename(rel).toLowerCase();
            if (
              base === 'jobs.json' ||
              base === 'export-jobs.json' ||
              base === 'exports.json' ||
              base === 'export-history.json'
            ) {
              return false;
            }
            return true;
          },
        });
        await this.ensureProjectDirs(dstSlug);
        const nowIso = new Date().toISOString();
        const cloned = structuredClone(srcProject);
        cloned.metadata.slug = dstSlug;
        cloned.metadata.title = title || `${srcProject.metadata.title} (Copy)`;
        cloned.metadata.revision = 1;
        cloned.metadata.createdAt = nowIso;
        cloned.metadata.updatedAt = nowIso;
        cloned.changeLog = [];
        cloned.comments = [];
        cloned.lease = null;
        const jsonPath = await this.getProjectJsonPath(dstSlug);
        await atomicWriteJson(jsonPath, ProjectStateSchema.parse(cloned));
        return this.getProject(dstSlug);
      }),
    );
  }

  async renameProject(sourceSlug, { title, newSlug }) {
    const srcSlug = assertValidSlug(sourceSlug);
    if (newSlug && newSlug !== srcSlug) {
      const dstSlug = assertValidSlug(newSlug);
      const srcDir = await this.getProjectDir(srcSlug);
      const dstDir = await this.getProjectDir(dstSlug);
      const [firstLock, secondLock] = [srcSlug, dstSlug].sort();
      return withSlugLock(firstLock, () =>
        withSlugLock(secondLock, async () => {
          const current = await this.getProject(srcSlug);
          try {
            await fs.access(dstDir);
            throw new HttpError(409, `Project '${dstSlug}' already exists`, 'project_exists');
          } catch (err) {
            if (err instanceof HttpError) throw err;
            if (err?.code !== 'ENOENT') throw err;
          }
          await fs.rename(srcDir, dstDir);
          const nowIso = new Date().toISOString();
          current.metadata.slug = dstSlug;
          if (title) current.metadata.title = title;
          current.metadata.revision += 1;
          current.metadata.updatedAt = nowIso;
          const jsonPath = await this.getProjectJsonPath(dstSlug);
          const validated = ProjectStateSchema.parse(current);
          await atomicWriteJson(jsonPath, validated);
          return validated;
        }),
      );
    }

    const { project } = await this.mutateProject(srcSlug, (draft) => {
      if (title && typeof title === 'string' && title.trim()) {
        draft.metadata.title = title.trim();
      }
    });
    return project;
  }

  async saveProject(slug, rawProject, { expectedRevision } = {}) {
    const validSlug = assertValidSlug(slug);
    const parsed = ProjectStateSchema.safeParse(rawProject);
    if (!parsed.success) {
      throw new HttpError(400, 'Invalid project payload', 'validation_error', parsed.error.flatten());
    }
    if (parsed.data.metadata.slug !== validSlug) {
      throw new HttpError(400, `Project metadata.slug '${parsed.data.metadata.slug}' does not match route slug '${validSlug}'`, 'slug_mismatch');
    }

    return withSlugLock(validSlug, async () => {
      const jsonPath = await this.getProjectJsonPath(validSlug);
      let current = null;
      try {
        const text = await fs.readFile(jsonPath, 'utf8');
        current = ProjectStateSchema.parse(JSON.parse(text));
      } catch (err) {
        if (err?.code !== 'ENOENT') {
          if (err instanceof HttpError) throw err;
        }
      }

      if (expectedRevision !== undefined && current && current.metadata.revision !== expectedRevision) {
        throw new HttpError(
          409,
          `Revision conflict: expected ${expectedRevision}, current is ${current.metadata.revision}`,
          'revision_conflict',
          { expectedRevision, currentRevision: current.metadata.revision },
        );
      }

      await this.ensureProjectDirs(validSlug);
      const nextRevision = current ? current.metadata.revision + 1 : parsed.data.metadata.revision + 1;
      const nowIso = new Date().toISOString();
      const nextProject = {
        ...parsed.data,
        metadata: {
          ...parsed.data.metadata,
          slug: validSlug,
          revision: nextRevision,
          createdAt: current?.metadata.createdAt ?? parsed.data.metadata.createdAt,
          updatedAt: nowIso,
        },
      };

      await atomicWriteJson(jsonPath, nextProject);
      return nextProject;
    });
  }

  async mutateProject(slug, mutator) {
    const validSlug = assertValidSlug(slug);
    return withSlugLock(validSlug, async () => {
      const current = await this.getProject(validSlug);
      const draft = structuredClone(current);
      const result = await mutator(draft, current);
      const validated = ProjectStateSchema.parse(draft);
      const nowIso = new Date().toISOString();
      validated.metadata.revision = current.metadata.revision + 1;
      validated.metadata.updatedAt = nowIso;
      const jsonPath = await this.getProjectJsonPath(validSlug);
      await atomicWriteJson(jsonPath, validated);
      return { project: validated, previousProject: current, result };
    });
  }

  async deleteProject(slug) {
    const validSlug = assertValidSlug(slug);
    return withSlugLock(validSlug, async () => {
      const dir = await this.getProjectDir(validSlug);
      try {
        await fs.access(dir);
      } catch (err) {
        if (err?.code === 'ENOENT') {
          throw new HttpError(404, `Project '${validSlug}' not found`, 'project_not_found');
        }
        throw err;
      }
      await fs.rm(dir, { recursive: true, force: true });
      return { ok: true, slug: validSlug };
    });
  }

  buildDeliveryManifest(project) {
    const mediaById = new Map(project.mediaBin.map((asset) => [asset.id, asset]));
    const sortedClips = [...project.timeline.clips].sort((a, b) => a.startSec - b.startSec);

    const scenes = sortedClips
      .filter((clip) => {
        const asset = clip.mediaId ? mediaById.get(clip.mediaId) : null;
        return (asset && asset.kind === 'html_scene') || Boolean(clip.textContent);
      })
      .map((clip) => {
        const asset = clip.mediaId ? mediaById.get(clip.mediaId) : null;
        const visibleCopy = [];
        if (clip.textContent?.text) {
          visibleCopy.push(clip.textContent.text);
        }
        if (clip.sceneProps && typeof clip.sceneProps.headline === 'string') {
          visibleCopy.push(clip.sceneProps.headline);
        } else if (asset?.defaultProps && typeof asset.defaultProps.headline === 'string') {
          visibleCopy.push(asset.defaultProps.headline);
        }
        return {
          clipId: clip.id,
          sceneId: asset?.sceneId ?? null,
          name: clip.name,
          startSec: clip.startSec,
          durationSec: clip.durationSec,
          appBuildRef: asset?.appBuildRef,
          visibleCopy,
        };
      });

    const activeTrack =
      project.captions.tracks.find((t) => t.id === project.captions.activeTrackId) ??
      project.captions.tracks[0];
    const captions = activeTrack ? [...activeTrack.cues].sort((a, b) => a.startSec - b.startSec) : [];

    const generatedAssets = project.mediaBin
      .filter((asset) => asset.kind === 'generated' && asset.provenance)
      .map((asset) => ({
        mediaId: asset.id,
        name: asset.name,
        relPath: asset.relPath,
        slot: asset.provenance.slot,
        modelName: asset.provenance.modelName,
        modelLicense: asset.provenance.modelLicense,
        workflowRelPath: asset.provenance.workflowRelPath,
        seed: asset.provenance.seed,
      }));

    return {
      projectSlug: project.metadata.slug,
      title: project.metadata.title,
      generatedAt: new Date().toISOString(),
      scenes,
      captions,
      generatedAssets,
    };
  }
}

// ============================================================================
// Captions SRT/VTT Serialization & Parsing
// ============================================================================

export function cuesToSrt(cues) {
  const sorted = [...(cues || [])].sort((a, b) => a.startSec - b.startSec);
  if (sorted.length === 0) return '';
  const nodes = sorted.map((cue) => ({
    type: 'cue',
    data: {
      start: Math.max(0, Math.round(cue.startSec * 1000)),
      end: Math.max(1, Math.round(cue.endSec * 1000)),
      text: cue.speaker ? `${cue.speaker}: ${cue.text}` : cue.text,
    },
  }));
  return stringifySubtitleSync(nodes, { format: 'SRT' });
}

export function parseCaptionsText(content, format = 'srt') {
  const trimmed = String(content ?? '').trim();
  if (!trimmed) return [];
  const normalized =
    format === 'vtt' && !trimmed.startsWith('WEBVTT')
      ? `WEBVTT\n\n${trimmed}`
      : trimmed;
  const nodes = parseSubtitleSync(normalized);
  const cues = [];
  let idx = 1;
  for (const node of nodes) {
    if (node.type !== 'cue' || !node.data) continue;
    const startSec = Math.max(0, Number(node.data.start) / 1000);
    const endSec = Math.max(startSec + 0.05, Number(node.data.end) / 1000);
    const text = String(node.data.text ?? '').trim();
    if (!text) continue;
    cues.push({
      id: `cue_${idx++}`,
      startSec,
      endSec,
      text,
    });
  }
  return cues;
}
