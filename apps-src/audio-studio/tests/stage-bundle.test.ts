import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import {
  MAX_BUNDLE_BYTES,
  MAX_BUNDLE_FILES,
  stageBundle,
  validateBundleDir,
} from '../scripts/stage-bundle.mjs';
import { loadCliRegistry } from '../src/cli/registry.mjs';

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(import.meta.dirname, '..');

describe('stage-bundle.mjs packaging and self-contained CLI', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('stages a self-contained bundle within 500 files / 50 MiB and lists every registered CLI noun from the bundle', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'aus-stage-test-'));
    tempDirs.push(tmp);
    const outDir = path.join(tmp, 'bundle');

    const result = stageBundle({ rootDir: REPO_ROOT, outDir });

    expect(result.fileCount).toBeGreaterThan(20);
    expect(result.fileCount).toBeLessThanOrEqual(MAX_BUNDLE_FILES);
    expect(result.totalBytes).toBeGreaterThan(100_000);
    expect(result.totalBytes).toBeLessThanOrEqual(MAX_BUNDLE_BYTES);

    // The UI entry must sit at the bundle root so relative ./api/... resolves to the app's
    // proxied /api mount (an entry under dist/ made every UI request 404 in the installed app).
    const stagedManifest = JSON.parse(await fs.readFile(path.join(outDir, 'domios-app.json'), 'utf8'));
    expect(stagedManifest.entry).toBe('index.html');
    await expect(fs.access(path.join(outDir, 'dist', 'index.html'))).rejects.toThrow();
    expect(await fs.readFile(path.join(outDir, 'index.html'), 'utf8')).toMatch(/src="\.\/assets\//);

    // Core bundle files present
    for (const required of [
      'index.html',
      'dist/server/index.mjs',
      'SKILL.md',
      'NOTICE.md',
      'scripts/fetch-genre-assets.py',
      'library/genre-assets.json',
      'domios-app.json',
      'package.json',
      'bin/aus.mjs',
      'src/cli/main.mjs',
      'src/cli/registry.mjs',
      'src/domains/library/cli.mjs',
      'src/domains/arrange/cli.mjs',
      'src/domains/synth/cli.mjs',
      'src/domains/analysis/cli.mjs',
      'src/domains/sequencer/cli.mjs',
      'src/domains/render/cli.mjs',
      'engines/additive.engine.json',
      'engines/fm.engine.json',
      'engines/sampler.engine.json',
      'engines/subtractive.engine.json',
      'engines/wavetable.engine.json',
      'node_modules/playwright-core/package.json',
      'node_modules/workerpool/package.json',
      'licenses/workerpool.txt',
      'node_modules/minisearch/LICENSE.txt',
      'library/knowledge/braam.md',
      'library/knowledge/research/groove-syncopation-witek.md',
    ]) {
      expect(result.files, `missing ${required}`).toContain(required);
    }

    // No forbidden files or extra node_modules packages
    for (const f of result.files) {
      expect(f).not.toMatch(/(?:^|\/)\.env(?:\.|$)/i);
      expect(f).not.toMatch(/\.(?:db|sqlite3?|log)$/i);
      expect(f).not.toMatch(/(?:^|\/)\.git(?:\/|$)/i);
      if (f.startsWith('node_modules/')) {
        expect(f.startsWith('node_modules/playwright-core/') || f.startsWith('node_modules/workerpool/') || f.startsWith('node_modules/minisearch/')).toBe(true);
      }
    }

    // Run `node <bundle>/bin/aus.mjs --help` from the staged bundle dir and check every registered noun
    const { stdout, stderr } = await execFileAsync(process.execPath, [path.join(outDir, 'bin', 'aus.mjs'), '--help'], {
      cwd: outDir,
      windowsHide: true,
      timeout: 15_000,
    });
    expect(stderr).toBe('');

    const search = await execFileAsync(process.execPath, [path.join(outDir, 'bin', 'aus.mjs'), 'essence', 'search', 'groove syncopation'], {
      cwd: outDir, windowsHide: true, timeout: 15_000,
    });
    expect(search.stdout).toContain('knowledge:groove-syncopation-witek');

    const registry = await loadCliRegistry();
    expect(registry.size).toBeGreaterThan(0);
    for (const noun of registry.keys()) {
      expect(stdout, `bundled CLI --help is missing noun "${noun}"`).toMatch(
        new RegExp(`^\\s+${noun}\\b`, 'm'),
      );
    }
  });

  it('stages workerpool and bundled-library license notices', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'aus-stage-fixture-'));
    tempDirs.push(tmp);
    const root = path.join(tmp, 'root');
    for (const dir of ['dist/server', 'bin', 'node_modules/playwright-core', 'node_modules/workerpool/src', 'node_modules/minisearch/dist/es', 'node_modules/etag', 'node_modules/fresh', 'node_modules/lru-cache', 'node_modules/range-parser', 'scripts']) {
      await fs.mkdir(path.join(root, dir), { recursive: true });
    }
    await fs.writeFile(path.join(root, 'dist/index.html'), '<html></html>');
    await fs.writeFile(path.join(root, 'dist/server/index.mjs'), '');
    await fs.writeFile(path.join(root, 'bin/aus.mjs'), '');
    await fs.writeFile(path.join(root, 'SKILL.md'), '');
    await fs.writeFile(path.join(root, 'NOTICE.md'), 'fixture notice');
    await fs.writeFile(path.join(root, 'scripts/fetch-genre-assets.py'), 'fixture fetch script');
    await fs.writeFile(path.join(root, 'domios-app.json'), '{}');
    await fs.writeFile(path.join(root, 'package.json'), JSON.stringify({ type: 'module', dependencies: { 'playwright-core': '1.0.0', workerpool: '10.0.3' } }));
    await fs.writeFile(path.join(root, 'node_modules/playwright-core/package.json'), '{}');
    await fs.writeFile(path.join(root, 'node_modules/workerpool/package.json'), '{}');
    await fs.writeFile(path.join(root, 'node_modules/workerpool/src/index.js'), '');
    await fs.writeFile(path.join(root, 'node_modules/minisearch/package.json'), '{}');
    await fs.writeFile(path.join(root, 'node_modules/minisearch/LICENSE.txt'), 'MIT');
    await fs.writeFile(path.join(root, 'node_modules/minisearch/dist/es/index.js'), '');
    for (const name of ['etag', 'fresh', 'lru-cache', 'range-parser', 'workerpool']) {
      await fs.writeFile(path.join(root, 'node_modules', name, 'LICENSE'), `${name} license`);
    }
    await fs.mkdir(path.join(root, 'library/knowledge/research'), { recursive: true });
    await fs.copyFile(path.join(REPO_ROOT, 'library/knowledge/research/groove-syncopation-witek.md'), path.join(root, 'library/knowledge/research/groove-syncopation-witek.md'));
    const outDir = path.join(tmp, 'bundle');
    const result = stageBundle({ rootDir: root, outDir });
    expect(result.files).toContain('node_modules/workerpool/src/index.js');
    expect(result.files).toContain('licenses/workerpool.txt');
    expect(await fs.readFile(path.join(outDir, 'NOTICE.md'), 'utf8')).toBe('fixture notice');
    expect(await fs.readFile(path.join(outDir, 'scripts/fetch-genre-assets.py'), 'utf8')).toBe('fixture fetch script');
    expect(await fs.readFile(path.join(outDir, 'library/knowledge/research/groove-syncopation-witek.md'), 'utf8')).toContain('Verified-source:');
    expect(JSON.parse(await fs.readFile(path.join(outDir, 'package.json'), 'utf8')).dependencies.workerpool).toBe('10.0.3');
  });

  it('rejects forbidden files, disallowed node_modules packages, and file/size limits with one sentence', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'aus-stage-guard-'));
    tempDirs.push(tmp);

    // Disallowed .env file
    const envDir = path.join(tmp, 'has-env');
    await fs.mkdir(envDir, { recursive: true });
    await fs.writeFile(path.join(envDir, '.env.local'), 'SECRET=1\n');
    expect(() => validateBundleDir(envDir)).toThrow(/forbidden path "\.env\.local"/);

    // Disallowed extra node_modules package
    const nmDir = path.join(tmp, 'has-extra-nm');
    await fs.mkdir(path.join(nmDir, 'node_modules', 'left-pad'), { recursive: true });
    await fs.writeFile(path.join(nmDir, 'node_modules', 'left-pad', 'index.js'), '');
    expect(() => validateBundleDir(nmDir)).toThrow(/disallowed node_modules package "left-pad"/);

    // File count limit
    const countDir = path.join(tmp, 'too-many');
    await fs.mkdir(countDir, { recursive: true });
    await fs.writeFile(path.join(countDir, 'a.txt'), 'a');
    await fs.writeFile(path.join(countDir, 'b.txt'), 'b');
    expect(() => validateBundleDir(countDir, { maxFiles: 1 })).toThrow(/exceeds the 1-file limit/);
  });
});
