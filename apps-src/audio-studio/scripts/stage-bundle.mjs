#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const MAX_BUNDLE_FILES = 500;
export const MAX_BUNDLE_BYTES = 50 * 1024 * 1024; // 50 MiB
const ALLOWED_NODE_MODULES = new Set(['playwright-core', 'workerpool', 'minisearch']);

const FORBIDDEN_BASENAMES = [
  /^\.git$/i,
  /^\.env(?:\..+)?$/i,
  /\.db$/i,
  /\.sqlite(?:3)?(?:-wal|-shm)?$/i,
  /\.log$/i,
];

const RELATIVE_IMPORT_PATTERNS = [
  /(?:^|[\s;])(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?['"](\.\.?\/[^'"]+)['"]/g,
  /\bimport\s*\(\s*['"](\.\.?\/[^'"]+)['"]\s*\)/g,
];

function resolveLocalImport(fromFile, spec) {
  const base = path.resolve(path.dirname(fromFile), spec);
  const candidates = [base, `${base}.mjs`, `${base}.js`, path.join(base, 'index.mjs'), path.join(base, 'index.js')];
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // continue
    }
  }
  return null;
}

function collectCliClosure(rootDir) {
  const seeds = [];
  const binFile = path.join(rootDir, 'bin', 'aus.mjs');
  if (!fs.existsSync(binFile)) {
    throw new Error('Missing CLI entrypoint bin/aus.mjs; cannot stage bundle.');
  }
  seeds.push(binFile);

  const cliDir = path.join(rootDir, 'src', 'cli');
  if (fs.existsSync(cliDir)) {
    for (const name of fs.readdirSync(cliDir).sort()) {
      if (name.endsWith('.mjs') && !/\.(?:test|spec)\.mjs$/i.test(name)) {
        seeds.push(path.join(cliDir, name));
      }
    }
  }

  const domainsDir = path.join(rootDir, 'src', 'domains');
  if (fs.existsSync(domainsDir)) {
    const entries = fs.readdirSync(domainsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const cliFile = path.join(domainsDir, entry.name, 'cli.mjs');
      if (fs.existsSync(cliFile)) {
        seeds.push(cliFile);
      }
    }
  }

  const absRoot = path.resolve(rootDir);
  const visited = new Set();
  const queue = [...seeds];

  while (queue.length > 0) {
    const current = path.resolve(queue.shift());
    if (visited.has(current)) continue;
    const rel = path.relative(absRoot, current);
    if (rel.startsWith('..') || path.isAbsolute(rel)) continue;
    visited.add(current);

    if (!/\.(?:mjs|js|cjs)$/i.test(current)) continue;
    const source = fs.readFileSync(current, 'utf8');
    for (const pattern of RELATIVE_IMPORT_PATTERNS) {
      pattern.lastIndex = 0;
      let match;
      while ((match = pattern.exec(source)) !== null) {
        const target = resolveLocalImport(current, match[1]);
        if (target && !visited.has(target)) {
          queue.push(target);
        }
      }
    }
  }

  return [...visited].sort((a, b) => a.localeCompare(b));
}

function copyDirDeterministic(srcDir, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  const entries = fs.readdirSync(srcDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (/\.map$|\.(?:test|spec)\.[cm]?[jt]sx?$/.test(entry.name) || ['__tests__', 'test', 'tests', '__mocks__'].includes(entry.name)) continue;
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    const stat = fs.statSync(srcPath);
    if (stat.isDirectory()) {
      copyDirDeterministic(srcPath, destPath);
    } else if (stat.isFile()) {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

export function validateBundleDir(bundleDir, opts = {}) {
  const maxFiles = opts.maxFiles ?? MAX_BUNDLE_FILES;
  const maxBytes = opts.maxBytes ?? MAX_BUNDLE_BYTES;
  const absBundle = path.resolve(bundleDir);

  if (!fs.existsSync(absBundle)) {
    throw new Error(`Bundle directory "${absBundle}" does not exist.`);
  }

  let fileCount = 0;
  let totalBytes = 0;
  const files = [];

  function walk(dirAbs) {
    const entries = fs.readdirSync(dirAbs, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = path.join(dirAbs, entry.name);
      const relPosix = path.relative(absBundle, full).split(path.sep).join('/');

      for (const re of FORBIDDEN_BASENAMES) {
        if (re.test(entry.name)) {
          throw new Error(`Bundle contains forbidden path "${relPosix}".`);
        }
      }

      if (relPosix.startsWith('node_modules/')) {
        const segments = relPosix.split('/');
        const topPkg = segments[1];
        if (!ALLOWED_NODE_MODULES.has(topPkg)) {
          throw new Error(`Bundle contains disallowed node_modules package "${topPkg}".`);
        }
      }

      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        const stat = fs.statSync(full);
        fileCount += 1;
        totalBytes += stat.size;
        files.push(relPosix);
      }
    }
  }

  walk(absBundle);

  if (fileCount > maxFiles) {
    throw new Error(`Bundle exceeds the ${maxFiles}-file limit (${fileCount} files).`);
  }
  if (totalBytes > maxBytes) {
    const mib = (totalBytes / (1024 * 1024)).toFixed(2);
    const limitMib = (maxBytes / (1024 * 1024)).toFixed(0);
    throw new Error(`Bundle exceeds the ${limitMib} MiB size limit (${mib} MiB).`);
  }

  return { fileCount, totalBytes, files };
}

export function stageBundle(opts = {}) {
  const rootDir = path.resolve(opts.rootDir ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'));
  const outDir = path.resolve(opts.outDir ?? path.join(rootDir, 'dist', 'bundle'));

  const distIndex = path.join(rootDir, 'dist', 'index.html');
  const distAssets = path.join(rootDir, 'dist', 'assets');
  const distServer = path.join(rootDir, 'dist', 'server', 'index.mjs');
  const skillFile = path.join(rootDir, 'SKILL.md');
  const manifestFile = path.join(rootDir, 'domios-app.json');
  const pkgFile = path.join(rootDir, 'package.json');
  const pwLink = path.join(rootDir, 'node_modules', 'playwright-core');

  for (const [label, filePath] of [
    ['dist/index.html', distIndex],
    ['dist/server/index.mjs', distServer],
    ['SKILL.md', skillFile],
    ['domios-app.json', manifestFile],
    ['package.json', pkgFile],
  ]) {
    if (!fs.existsSync(filePath)) {
      throw new Error(`Missing required build artifact "${label}"; run "pnpm build" before staging the bundle.`);
    }
  }

  if (!fs.existsSync(pwLink)) {
    throw new Error('Missing node_modules/playwright-core; run "pnpm install" before staging the bundle.');
  }

  // Wipe and rebuild deterministically
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });

  // 1. Built client at the bundle ROOT (entry "index.html"): the UI calls relative ./api/...,
  //    which must resolve to /apps/<id>/api/... — an entry under dist/ would resolve to
  //    /apps/<id>/dist/api/... and every UI request would 404. Server output stays under dist/server.
  fs.mkdirSync(path.join(outDir, 'dist'), { recursive: true });
  fs.copyFileSync(distIndex, path.join(outDir, 'index.html'));
  if (fs.existsSync(distAssets)) {
    copyDirDeterministic(distAssets, path.join(outDir, 'assets'));
  }
  copyDirDeterministic(path.join(rootDir, 'dist', 'server'), path.join(outDir, 'dist', 'server'));

  // 2. Root docs, manifest, and minimal runtime package.json
  fs.copyFileSync(skillFile, path.join(outDir, 'SKILL.md'));
  fs.copyFileSync(path.join(rootDir, 'NOTICE.md'), path.join(outDir, 'NOTICE.md'));
  fs.mkdirSync(path.join(outDir, 'scripts'), { recursive: true });
  fs.copyFileSync(path.join(rootDir, 'scripts', 'fetch-genre-assets.py'), path.join(outDir, 'scripts', 'fetch-genre-assets.py'));
  fs.copyFileSync(manifestFile, path.join(outDir, 'domios-app.json'));

  const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'));
  const minimalPkg = {
    name: pkg.name,
    version: pkg.version,
    private: true,
    description: pkg.description,
    license: pkg.license,
    type: pkg.type,
    bin: pkg.bin,
    engines: pkg.engines,
    dependencies: {
      'playwright-core': pkg.dependencies?.['playwright-core'] ?? '^1.65.2',
      'workerpool': pkg.dependencies?.workerpool ?? '^10.0.3',
      'minisearch': pkg.dependencies?.minisearch ?? '^7.2.0',
    },
  };
  fs.writeFileSync(path.join(outDir, 'package.json'), `${JSON.stringify(minimalPkg, null, 2)}\n`, 'utf8');

  // 3. Self-contained CLI modules (bin/aus.mjs, src/cli/*.mjs, src/domains/*/cli.mjs + relative imports)
  const cliFiles = collectCliClosure(rootDir);
  for (const absSrc of cliFiles) {
    const rel = path.relative(rootDir, absSrc);
    const dest = path.join(outDir, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(absSrc, dest);
  }

  // Preserve the notices for libraries bundled into the application and worker.
  const licensesDir = path.join(outDir, 'licenses');
  fs.mkdirSync(licensesDir, { recursive: true });
  for (const name of ['etag', 'fresh', 'lru-cache', 'range-parser', 'workerpool']) {
    fs.copyFileSync(path.join(rootDir, 'node_modules', name, 'LICENSE'), path.join(licensesDir, `${name}.txt`));
  }

  // 4. Built-in engine definitions
  const enginesDir = path.join(rootDir, 'engines');
  if (fs.existsSync(enginesDir)) {
    fs.mkdirSync(path.join(outDir, 'engines'), { recursive: true });
    for (const name of fs.readdirSync(enginesDir).sort()) {
      if (name.endsWith('.engine.json')) {
        fs.copyFileSync(path.join(enginesDir, name), path.join(outDir, 'engines', name));
      }
    }
  }

  // 5. Dereferenced node_modules/playwright-core
  const pwReal = fs.realpathSync(pwLink);
  copyDirDeterministic(pwReal, path.join(outDir, 'node_modules', 'playwright-core'));
  const workerpoolReal = fs.realpathSync(path.join(rootDir, 'node_modules', 'workerpool'));
  copyDirDeterministic(workerpoolReal, path.join(outDir, 'node_modules', 'workerpool'));

  // Stage the MIT-licensed search runtime and its notice, plus library data.
  const miniSrc = fs.realpathSync(path.join(rootDir, 'node_modules', 'minisearch'));
  const miniDest = path.join(outDir, 'node_modules', 'minisearch');
  fs.mkdirSync(path.join(miniDest, 'dist', 'es'), { recursive: true });
  for (const name of ['package.json', 'LICENSE.txt']) fs.copyFileSync(path.join(miniSrc, name), path.join(miniDest, name));
  fs.copyFileSync(path.join(miniSrc, 'dist', 'es', 'index.js'), path.join(miniDest, 'dist', 'es', 'index.js'));
  const libraryDir = path.join(rootDir, 'library');
  if (fs.existsSync(libraryDir)) copyDirDeterministic(libraryDir, path.join(outDir, 'library'));

  // 6. Validate limits and forbidden files
  const stats = validateBundleDir(outDir, opts);
  return { outDir, ...stats };
}

function parseOutArg(argv) {
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--out' && argv[i + 1]) {
      return path.resolve(process.cwd(), argv[i + 1]);
    }
    if (argv[i].startsWith('--out=')) {
      const value = argv[i].slice('--out='.length);
      if (value) return path.resolve(process.cwd(), value);
    }
  }
  return undefined;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const outDir = parseOutArg(process.argv.slice(2));
    const res = stageBundle({ outDir });
    const mib = (res.totalBytes / (1024 * 1024)).toFixed(2);
    console.log(`Staged bundle at ${res.outDir} (${res.fileCount} files, ${mib} MiB).`);
  } catch (err) {
    const msg = (err instanceof Error ? err.message : String(err)).replace(/\s+/g, ' ').trim();
    console.error(msg);
    process.exitCode = 1;
  }
}
