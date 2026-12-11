import fsp from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const WORKSPACE_ROOT = process.cwd();
const SCAN_ROOTS = ['src', 'server', 'bin', 'src/cli', 'starters', 'SKILL.md'];
const PERSONAL_SCRUB_ROOTS = ['src', 'server', 'bin', 'src/cli', 'starters', 'docs', 'film', 'media', 'scripts', 'SKILL.md'];
const TEXT_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.mjs',
  '.cjs',
  '.json',
  '.css',
  '.html',
  '.md',
]);

const FORBIDDEN_PATTERNS = [
  { label: 'BLACKSTAR', regex: /BLACKSTAR/i },
  { label: 'ROG', regex: /\bROG\b/ },
  { label: 'MiniMax', regex: /MiniMax/i },
  { label: 'H3', regex: /\bH3\b/ },
  { label: 'LTX', regex: /\bLTX\b/ },
  { label: 'Animo', regex: /Animo/i },
  { label: 'Reel', regex: /\bReel\b/ },
  { label: 'Rita', regex: /\bRita\b/i },
  { label: 'C:/Developer', regex: /C:[/\\]Developer/i },
  { label: 'ts.net', regex: /ts\.net/i },
  { label: ':7801', regex: /:7801\b/ },
  { label: ':7821', regex: /:7821\b/ },
  { label: ':7841', regex: /:7841\b/ },
  { label: ':8767', regex: /:8767\b/ },
  { label: ':8768', regex: /:8768\b/ },
  { label: 'picture_1', regex: /\bpicture_1\b/i },
  { label: 'RTX 4090', regex: /RTX\s*4090/i },
];

const PERSONAL_AND_DEV_PATTERNS = [
  { label: 'Reviewer', regex: /\bReviewer\b/i },
  { label: 'Sora', regex: /\bSora\b/i },
  { label: 'Milo', regex: /\bMilo\b/i },
  { label: 'Cora', regex: /\bCora\b/i },
  { label: 'Kael', regex: /\bKael\b/i },
  { label: 'Taro', regex: /\bTaro\b/i },
  { label: 'app_ba80dfe3', regex: /app_ba80dfe3/i },
  { label: 'C:/Users/Example', regex: /C:[/\\]Users[/\\]Example/i },
  { label: '127.0.0.1:5xxxx', regex: /127\.0\.0\.1:5\d{4}\b/ },
];

async function collectFiles(targetPath, seen) {
  const results = [];
  let st;
  try {
    st = await fsp.stat(targetPath);
  } catch (err) {
    if (err?.code === 'ENOENT') return results;
    throw err;
  }
  if (st.isFile()) {
    const ext = path.extname(targetPath).toLowerCase();
    if (!TEXT_EXTENSIONS.has(ext)) return results;
    const resolved = path.resolve(targetPath);
    if (!seen.has(resolved)) {
      seen.add(resolved);
      results.push(resolved);
    }
    return results;
  }
  let entries;
  try {
    entries = await fsp.readdir(targetPath, { withFileTypes: true });
  } catch (err) {
    if (err?.code === 'ENOENT') return results;
    throw err;
  }
  for (const entry of entries) {
    const full = path.join(targetPath, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === 'dist-template' || entry.name === '.git') continue;
      // Skip gitignored media capture/render output directories
      const relDir = path.relative(WORKSPACE_ROOT, full).replace(/\\/g, '/');
      if (/^media\/(stills|renders|archive|audio)(\/|$)/.test(relDir)) continue;
      results.push(...(await collectFiles(full, seen)));
    } else if (entry.isFile()) {
      const ext = path.extname(entry.name).toLowerCase();
      if (!TEXT_EXTENSIONS.has(ext)) continue;
      const resolved = path.resolve(full);
      if (seen.has(resolved)) continue;
      seen.add(resolved);
      results.push(resolved);
    }
  }
  return results;
}

describe('Generalization CI Guardrail', () => {
  it('contains zero hardcoded machine names, models, local paths, ports, personal names, or picture_1 across src/, server/, bin/, and src/cli/', async () => {
    const seen = new Set();
    const files = [];
    for (const relRoot of SCAN_ROOTS) {
      files.push(...(await collectFiles(path.join(WORKSPACE_ROOT, relRoot), seen)));
    }
    expect(files.length).toBeGreaterThan(0);

    const violations = [];
    for (const filePath of files) {
      const content = await fsp.readFile(filePath, 'utf8');
      const lines = content.split(/\r?\n/);
      lines.forEach((line, idx) => {
        for (const rule of FORBIDDEN_PATTERNS) {
          if (rule.regex.test(line)) {
            violations.push(
              `${path.relative(WORKSPACE_ROOT, filePath)}:${idx + 1} matched forbidden identifier "${rule.label}": ${line.trim()}`,
            );
          }
        }
      });
    }

    expect(violations).toEqual([]);
  });

  it('contains zero personal agent names, hardcoded user paths, dev app IDs, or ephemeral dev ports across src/, server/, bin/, docs/, film/, media/, and scripts/', async () => {
    const seen = new Set();
    const files = [];
    for (const relRoot of PERSONAL_SCRUB_ROOTS) {
      files.push(...(await collectFiles(path.join(WORKSPACE_ROOT, relRoot), seen)));
    }
    expect(files.length).toBeGreaterThan(0);

    const violations = [];
    for (const filePath of files) {
      const relPath = path.relative(WORKSPACE_ROOT, filePath).replace(/\\/g, '/');
      const content = await fsp.readFile(filePath, 'utf8');
      const lines = content.split(/\r?\n/);
      lines.forEach((line, idx) => {
        for (const rule of PERSONAL_AND_DEV_PATTERNS) {
          // Allow the explicit coordinator status handoff marker in internal non-shipped docs/STATUS.md
          if (
            relPath === 'docs/STATUS.md' &&
            rule.label === 'Reviewer' &&
            /\bReviewer UX (?:pass|round 2) ready\b/.test(line)
          ) {
            continue;
          }
          if (rule.regex.test(line)) {
            violations.push(
              `${path.relative(WORKSPACE_ROOT, filePath)}:${idx + 1} matched forbidden identifier "${rule.label}": ${line.trim()}`,
            );
          }
        }
      });
    }

    expect(violations).toEqual([]);
  });
});
