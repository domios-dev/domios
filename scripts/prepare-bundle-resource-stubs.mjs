#!/usr/bin/env node
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const markerName = '.codeterm-compile-stubs';
const content = 'CODETERM_COMPILE_STUB: never package this file\n';

function stageRoot(root) {
  return path.join(root, 'target', 'domios-package');
}

export function requiredPaths(target) {
  const windows = target.endsWith('-pc-windows-msvc');
  const mac = target.endsWith('-apple-darwin');
  const server = windows ? 'domios-server.exe' : 'domios-server';
  const cli = windows ? 'codeterm.exe' : 'codeterm';
  const files = [
    'server-component.json', `cli/${cli}`, `cli/${cli.replace('codeterm', 'domios')}`, 'dist/index.html',
    'LICENSE', 'NOTICE', `domios-server/${server}`,
  ];
  if (windows) {
    const arch = target.startsWith('aarch64-') ? 'arm64' : 'x64';
    files.push(`conpty/${arch}/OpenConsole.exe`, `conpty/${arch}/conpty.dll`);
  }
  if (mac) files.push(`domios-server/domios-server-${target}`);
  return files;
}

const coreAppStubMarker = '<!-- codeterm-core-app-compile-stub -->';

function coreAppDirs(root) {
  const apps = path.join(root, 'apps');
  if (!existsSync(apps)) return [];
  return readdirSync(apps, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && !entry.name.startsWith('.') && existsSync(path.join(apps, entry.name, 'domios-app.json')))
    .map(entry => path.join(apps, entry.name));
}

function studioPayloadDirs(root) {
  const catalog = JSON.parse(readFileSync(path.join(root, 'core-apps.json'), 'utf8'));
  return catalog.studios.map(slug => path.join(root, 'apps-src', slug, 'core-dist'));
}

export function studioPreparationPaths({ root = repo } = {}) {
  return studioPayloadDirs(root).flatMap(dir => [
    path.join(dir, 'index.html'), path.join(dir, 'domios-app.json'),
    path.join(dir, 'dist', 'server', 'index.mjs'), path.join(path.dirname(dir), 'domios-app.json'),
  ]);
}

export function coreAppIndexPaths({ root = repo } = {}) {
  return coreAppDirs(root).map(dir => path.join(dir, 'dist', 'index.html'));
}

// Compile-only builds embed core apps without running the frontend build; the marker keeps these out of packages.
export function prepareCoreAppStubs({ root = repo } = {}) {
  let created = 0;
  for (const index of coreAppIndexPaths({ root })) {
    if (checkedFile(index)) continue;
    const assets = path.join(path.dirname(index), 'assets');
    mkdirSync(assets, { recursive: true });
    writeFileSync(index, `<!doctype html><html><head>${coreAppStubMarker}</head><body><div id="root"></div><script type="module" src="./assets/compile-stub.js"></script></body></html>\n`, { flag: 'wx' });
    writeFileSync(path.join(assets, 'compile-stub.js'), '// compile-only core app stub\n', { flag: 'wx' });
    created += 1;
  }
  for (const payload of studioPayloadDirs(root)) {
    if (existsSync(payload)) {
      const index = path.join(payload, 'index.html');
      if (checkedFile(index) && readFileSync(index, 'utf8').includes(coreAppStubMarker)) {
        copyFileSync(path.join(path.dirname(payload), 'domios-app.json'), path.join(payload, 'domios-app.json'));
      }
      continue;
    }
    mkdirSync(path.join(payload, 'dist', 'server'), { recursive: true });
    writeFileSync(path.join(payload, 'index.html'), coreAppStubMarker);
    writeFileSync(path.join(payload, 'dist', 'server', 'index.mjs'), '// compile-only core app stub\n');
    copyFileSync(path.join(path.dirname(payload), 'domios-app.json'), path.join(payload, 'domios-app.json'));
    created += 1;
  }
  return created;
}

export function removeCoreAppStubs({ root = repo } = {}) {
  for (const payload of studioPayloadDirs(root)) {
    const index = path.join(payload, 'index.html');
    if (checkedFile(index) && readFileSync(index, 'utf8').includes(coreAppStubMarker)) rmSync(payload, { recursive: true, force: true });
  }
  for (const index of coreAppIndexPaths({ root })) {
    if (checkedFile(index) && readFileSync(index, 'utf8').includes(coreAppStubMarker)) {
      rmSync(path.dirname(index), { recursive: true, force: true });
    }
  }
}

function checkedFile(file) {
  if (!existsSync(file)) return false;
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`compile resource is not a regular file: ${file}`);
  return true;
}

export function prepareCompileBundleStubs({ root = repo, target }) {
  if (!/^(x86_64|aarch64)-(apple-darwin|unknown-linux-gnu|pc-windows-msvc)$/.test(target ?? '')) {
    throw new Error(`unsupported compile-stub target: ${target}`);
  }
  const stage = stageRoot(root);
  if (existsSync(stage) && (!lstatSync(stage).isDirectory() || lstatSync(stage).isSymbolicLink())) {
    throw new Error(`compile resource stage is not a directory: ${stage}`);
  }
  const missing = requiredPaths(target).filter(relative => !checkedFile(path.join(stage, relative)));
  const skills = path.join(stage, 'skills');
  const missingSkills = !existsSync(skills) || readdirSync(skills).length === 0;
  if (missing.length === 0 && !missingSkills) return { created: 0, stage };
  mkdirSync(stage, { recursive: true });
  const marker = path.join(stage, markerName);
  if (!checkedFile(marker)) writeFileSync(marker, content, { flag: 'wx' });
  for (const relative of missing) {
    const file = path.join(stage, relative);
    mkdirSync(path.dirname(file), { recursive: true });
    if (!checkedFile(file)) writeFileSync(file, content, { flag: 'wx' });
  }
  if (missingSkills) {
    mkdirSync(skills, { recursive: true });
    const file = path.join(skills, markerName);
    if (!checkedFile(file)) writeFileSync(file, content, { flag: 'wx' });
  }
  return { created: missing.length + Number(missingSkills), stage };
}

export function assertNoCompileBundleStubs({ root = repo } = {}) {
  const marker = path.join(stageRoot(root), markerName);
  if (existsSync(marker)) throw new Error(`compile-only resource stage cannot be packaged: ${marker}`);
  assertBuiltCoreApps({ root });
}

export function assertBuiltCoreApps({ root = repo } = {}) {
  for (const payload of studioPayloadDirs(root)) {
    const index = path.join(payload, 'index.html');
    if (!checkedFile(index) || readFileSync(index, 'utf8').includes(coreAppStubMarker) || !checkedFile(path.join(payload, 'dist', 'server', 'index.mjs'))) {
      throw new Error(`core app runtime is not built for packaging: ${payload}; run \`npm run build:core-apps\``);
    }
  }
  for (const index of coreAppIndexPaths({ root })) {
    if (!checkedFile(index) || readFileSync(index, 'utf8').includes(coreAppStubMarker)) {
      throw new Error(`core app is not built for packaging: ${index}; run \`npm run build:core-apps\``);
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const command = process.argv[2];
  if (command === 'prepare' && process.argv[3] === '--target' && process.argv[4]) {
    const result = prepareCompileBundleStubs({ target: process.argv[4] });
    process.stdout.write(`compile resource stubs created=${result.created}\n`);
  } else if (command === 'assert-package-ready' && process.argv.length === 3) {
    assertNoCompileBundleStubs();
  } else {
    throw new Error('usage: prepare-bundle-resource-stubs.mjs prepare --target <rust-target> | assert-package-ready');
  }
}
