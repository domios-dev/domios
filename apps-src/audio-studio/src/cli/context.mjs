import fs from 'node:fs/promises';
import path from 'node:path';

export const CONTEXT_FILENAME = '.aus-context.json';

export async function readProjectContext(cwd = process.cwd()) {
  const filePath = path.join(cwd, CONTEXT_FILENAME);
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.project === 'string' && parsed.project.trim()) {
      return parsed.project.trim();
    }
    return undefined;
  } catch {
    return undefined;
  }
}

export async function writeProjectContext(slug, cwd = process.cwd()) {
  const filePath = path.join(cwd, CONTEXT_FILENAME);
  await fs.writeFile(filePath, `${JSON.stringify({ project: slug }, null, 2)}\n`, 'utf8');
  return filePath;
}

/**
 * Resolves the active project slug per CONTRACT §6:
 * --project flag -> AUS_PROJECT -> .aus-context.json -> the only project on backend.
 */
export async function resolveProject({ flagProject, env = process.env, cwd = process.cwd(), listProjects }) {
  if (typeof flagProject === 'string' && flagProject.trim()) {
    return flagProject.trim();
  }
  if (env.AUS_PROJECT && env.AUS_PROJECT.trim()) {
    return env.AUS_PROJECT.trim();
  }
  const fromFile = await readProjectContext(cwd);
  if (fromFile) return fromFile;

  if (typeof listProjects === 'function') {
    try {
      const projects = await listProjects();
      if (Array.isArray(projects) && projects.length === 1 && projects[0]?.slug) {
        return projects[0].slug;
      }
    } catch {
      // Ignore discovery fallback error here.
    }
  }
  return undefined;
}
