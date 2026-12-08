import fs from 'node:fs';
import path from 'node:path';
import type { EngineDef } from '../../../shared/contract';
import { BUILT_IN_ENGINE_MAP, EngineRegistry, type EngineValidationResult, validateEngineDef } from './registry';

/**
 * Node-side filesystem loader/saver for project-local `<project>/engines/*.engine.json`.
 */
export class DiskEngineRegistry extends EngineRegistry {
  private readonly dirResolver: (project: string) => string;
  private lastRoot: string | null = null;

  constructor(dirResolver: (project: string) => string) {
    super();
    this.dirResolver = dirResolver;
  }

  private resolveRoot(sampleProject = 'a'): string | null {
    try {
      const resolved = this.dirResolver(sampleProject);
      return resolved ? path.dirname(resolved) : '';
    } catch {
      return null;
    }
  }

  /** Clear cached project engines whenever the active projectsRoot changes. */
  private syncRootIfChanged(sampleProject = 'a'): void {
    const root = this.resolveRoot(sampleProject);
    if (root === null) return;
    if (this.lastRoot !== null && root !== this.lastRoot) {
      this.clearAllProjects();
    }
    this.lastRoot = root;
  }

  private enginesDir(project: string): string {
    return path.join(this.dirResolver(project), 'engines');
  }

  override listSync(project?: string): EngineDef[] {
    this.syncRootIfChanged(project ?? 'a');
    return super.listSync(project);
  }

  override getSync(kind: string, project?: string): EngineDef | undefined {
    this.syncRootIfChanged(project ?? 'a');
    return super.getSync(kind, project);
  }

  /** Synchronously scan `<project>/engines/*.engine.json` into memory. */
  syncProject(project: string): void {
    this.syncRootIfChanged(project);
    this.clearProject(project);
    const dir = this.enginesDir(project);
    if (!fs.existsSync(dir)) return;
    const entries = fs.readdirSync(dir).sort();
    for (const file of entries) {
      if (!file.endsWith('.engine.json')) continue;
      const fullPath = path.join(dir, file);
      try {
        const raw = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
        const res = validateEngineDef(raw, false);
        if (res.ok && !BUILT_IN_ENGINE_MAP.has(res.engine.kind)) {
          this.setProjectEngine(project, res.engine);
        }
      } catch {
        // Ignore malformed files on scan; explicit engine.add validates strictly
      }
    }
  }

  async list(project?: string): Promise<EngineDef[]> {
    this.syncRootIfChanged(project ?? 'a');
    if (project) this.syncProject(project);
    return this.listSync(project);
  }

  async get(kind: string, project?: string): Promise<EngineDef | undefined> {
    this.syncRootIfChanged(project ?? 'a');
    if (project) this.syncProject(project);
    return this.getSync(kind, project);
  }

  /** Validate and persist a project-local engine JSON atomically. */
  addProjectEngine(project: string, raw: unknown): EngineValidationResult {
    this.syncRootIfChanged(project);
    const res = this.register(raw, project);
    if (!res.ok) return res;
    const dir = this.enginesDir(project);
    fs.mkdirSync(dir, { recursive: true });
    const target = path.join(dir, `${res.engine.kind}.engine.json`);
    const tmp = `${target}.tmp`;
    const serialized = `${JSON.stringify(
      {
        kind: res.engine.kind,
        title: res.engine.title,
        builtIn: false,
        params: res.engine.params,
        graph: res.engine.graph,
      },
      null,
      2,
    )}\n`;
    fs.writeFileSync(tmp, serialized, 'utf8');
    fs.renameSync(tmp, target);
    return res;
  }
}
