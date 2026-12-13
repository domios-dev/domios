#!/usr/bin/env node
// Caller: CI release-linux.yml, release-macos-build.yml, release-windows.yml; scripts tests/release-bundle-smoke.test.mjs
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, mkdtempSync, rmSync, appendFileSync, existsSync, realpathSync } from 'node:fs';
import { tmpdir, platform, arch } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateManifest } from './package-server-component-manifest.mjs';
import { runtimeFiles, validateSdkRuntimeFiles } from './plugin-runtime-files.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export function machine(bytes) {
  if (bytes.length < 64) throw new Error('Truncated executable');
  if (bytes[0] === 0x4d && bytes[1] === 0x5a) {
    const offset = bytes.readUInt32LE(0x3c);
    if (offset + 6 > bytes.length || bytes.toString('binary', offset, offset + 4) !== 'PE\0\0') throw new Error('Invalid PE header');
    return { format: 'PE', arch: ({ 0x8664: 'x64', 0xaa64: 'arm64' })[bytes.readUInt16LE(offset + 4)] };
  }
  if (bytes.subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]))) {
    if (bytes[4] !== 2 || bytes[5] !== 1) throw new Error('Expected ELF64 little endian');
    return { format: 'ELF', arch: ({ 62: 'x64', 183: 'arm64' })[bytes.readUInt16LE(18)] };
  }
  if (bytes.readUInt32LE(0) === 0xfeedfacf) {
    return { format: 'Mach-O', arch: ({ 0x01000007: 'x64', 0x0100000c: 'arm64' })[bytes.readUInt32LE(4)] };
  }
  throw new Error('Unsupported executable format');
}
export function assertMachine(bytes, expected, format) {
  const actual = machine(bytes);
  if (actual.arch !== expected || actual.format !== format) throw new Error(`Expected ${format}/${expected}, got ${actual.format}/${actual.arch}`);
}
/** DLL names a PE image imports, statically or delay-loaded. */
export function peImports(bytes) {
  machine(bytes);
  const pe = bytes.readUInt32LE(0x3c);
  const sections = bytes.readUInt16LE(pe + 6);
  const optional = pe + 24;
  const table = optional + bytes.readUInt16LE(pe + 20);
  const directories = optional + (bytes.readUInt16LE(optional) === 0x20b ? 112 : 96);
  const offset = rva => {
    for (let index = 0; index < sections; index++) {
      const row = table + index * 40;
      const address = bytes.readUInt32LE(row + 12);
      const size = Math.max(bytes.readUInt32LE(row + 8), bytes.readUInt32LE(row + 16));
      if (rva >= address && rva < address + size) return rva - address + bytes.readUInt32LE(row + 20);
    }
    throw new Error('PE import table points outside every section');
  };
  const names = [];
  for (const [directory, stride, nameField] of [[1, 20, 12], [13, 32, 4]]) {
    const rva = bytes.readUInt32LE(directories + directory * 8);
    if (!rva) continue;
    for (let row = offset(rva); bytes.readUInt32LE(row + nameField); row += stride) {
      const start = offset(bytes.readUInt32LE(row + nameField));
      names.push(bytes.toString('latin1', start, bytes.indexOf(0, start)));
    }
  }
  return names;
}
/** A clean Windows has no Visual C++ redistributable, and the installer ships none. */
export function redistributableImports(names) {
  return names.filter(name => /^(?:vcruntime|msvcp|msvcr|concrt|vcomp|vccorlib)\d.*\.dll$|^ucrtbased\.dll$/i.test(name));
}
function files(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? files(full) : entry.isFile() ? [full] : [];
  });
}
function one(items, predicate, label) {
  const matches = items.filter(predicate);
  if (matches.length !== 1) throw new Error(`Expected one ${label}, found ${matches.length}`);
  return matches[0];
}
export function packagedExecutables(extracted) {
  return {
    app: one(extracted, file => /[/\\]domios-app(?:\.exe)?$/.test(file) && !/[/\\]cli[/\\]/.test(file), 'app executable'),
    cli: one(extracted, file => /[/\\]cli[/\\]codeterm(?:-[^.]+)?(?:\.exe)?$/.test(file), 'embedded CLI'),
    server: one(extracted, file => /[/\\](?:MacOS|domios-server)[/\\]domios-server(?:\.exe)?$/.test(file), 'packaged server'),
  };
}
export function checkComponentManifest(extracted, executables, kind) {
  const file = one(extracted, item => path.basename(item) === 'server-component.json', 'component manifest');
  const manifest = validateManifest(JSON.parse(readFileSync(file, 'utf8')));
  const digest = executable => createHash('sha256').update(readFileSync(executable)).digest('hex');
  const expectedServer = kind === 'macos' ? '../MacOS/domios-server' : `domios-server/${path.basename(executables.server)}`;
  if (manifest.server_executable !== expectedServer || manifest.server_sha256 !== digest(executables.server)) {
    throw new Error('Packaged server does not match the component manifest');
  }
  if (kind === 'macos') {
    if (manifest.client_identity.kind !== 'macos_designated_requirement') throw new Error('Packaged client lacks its designated requirement');
  } else if (manifest.client_identity.kind !== 'sha256' || manifest.client_identity.sha256 !== digest(executables.app)) {
    throw new Error('Packaged client does not match the component manifest');
  }
  return manifest;
}
function run(command, args, cwd, timeout = 120000) {
  return execFileSync(command, args, { cwd, encoding: 'utf8', timeout, maxBuffer: 8 * 1024 * 1024 });
}
export function checkSdkRuntimePackaging(serverBytes, extractedFiles = [], pluginsRoot = path.join(root, 'plugins')) {
  for (const item of extractedFiles) {
    if (/(?:^|[/\\])@anthropic-ai[/\\]claude-agent-sdk-|[/\\]claude-agent-sdk-(?:darwin|linux|win32)-/.test(item)) {
      throw new Error(`Forbidden optional Claude SDK platform binary packaged: ${item}`);
    }
  }
  const plugins = readdirSync(pluginsRoot)
    .filter(name => name.startsWith('provider-') || ['analytics', 'browser'].includes(name))
    .filter(name => existsSync(path.join(pluginsRoot, name, 'plugin.json')));
  for (const name of plugins) {
    const dir = path.join(pluginsRoot, name);
    const manifest = JSON.parse(readFileSync(path.join(dir, 'plugin.json'), 'utf8'));
    if (!manifest?.capabilities?.agentRuntime?.sdkRuntime) continue;
    const files = runtimeFiles(dir);
    const sdk = validateSdkRuntimeFiles(dir, manifest, files);
    const required = [sdk.scriptRel, sdk.manifestRel, sdk.bundleRel, ...(sdk.rerankRel ? [sdk.rerankRel] : [])];
    for (const rel of required) {
      const content = readFileSync(path.join(dir, rel));
      if (!content.length || !serverBytes.includes(content)) {
        throw new Error(`Missing embedded SDK runtime bytes in server: ${name}/${rel}`);
      }
    }
  }
}

// The native client carries the source SHA; system plugins are embedded in the server it starts.
export function checkContents(appBytes, serverBytes, sha, extractedFiles = []) {
  if (!/^[a-f0-9]{40}$/.test(sha) || !appBytes.includes(Buffer.from(sha))) throw new Error('App does not contain exact source SHA');
  const plugins = readdirSync(path.join(root, 'plugins'))
    .filter(name => name.startsWith('provider-') || ['analytics', 'browser'].includes(name))
    .filter(name => existsSync(path.join(root, 'plugins', name, 'plugin.json')));
  for (const name of plugins) {
    for (const filename of ['plugin.json', 'plugin.js']) {
      const content = readFileSync(path.join(root, 'plugins', name, filename));
      if (!content.length || !serverBytes.includes(content)) throw new Error(`Missing embedded plugin bytes: ${name}/${filename}`);
    }
  }
  checkSdkRuntimePackaging(serverBytes, extractedFiles);
}
// A macOS x64 bundle built on Apple Silicon must run its CLI there, which needs Rosetta.
export function canExecuteTarget(target, host = { platform: platform(), arch: arch() }, rosetta = existsSync('/Library/Apple/usr/libexec/oah/libRosettaRuntime')) {
  if (target === host.arch) return true;
  if (host.platform === 'darwin' && host.arch === 'arm64' && target === 'x64') {
    if (!rosetta) throw new Error('The macOS x64 CLI must execute here: install Rosetta on this runner (softwareupdate --install-rosetta --agree-to-license)');
    return true;
  }
  return false;
}
export function smoke(kind, directory, sha, expectedArch) {
  const version = JSON.parse(readFileSync(path.join(root, 'package.json'))).version;
  const scratch = mkdtempSync(path.join(tmpdir(), 'release-bundle-check-'));
  try {
    const artifacts = files(path.resolve(directory));
    let format;
    if (kind === 'macos') {
      const bundle = one(artifacts, file => file.endsWith('.app.tar.gz'), 'macOS updater archive');
      expectedArch = bundle.includes('aarch64') ? 'arm64' : 'x64';
      run('tar', ['-xzf', bundle, '-C', scratch]);
      format = 'Mach-O';
      const app = path.join(scratch, 'Domios.app');
      run('codesign', ['--verify', '--deep', '--strict', app]);
      const dmg = one(artifacts, file => file.endsWith('.dmg'), 'notarized DMG');
      // The shipped DMG must pass stapler validate; bounded retries cover Apple's dropped ticket-service connections.
      run('bash', [path.join(root, 'scripts/staple-with-retry.sh'), dmg, 'validate'], undefined, 600000);
      const plistVersion = run('/usr/libexec/PlistBuddy', ['-c', 'Print :CFBundleShortVersionString', path.join(app, 'Contents/Info.plist')]).trim();
      if (plistVersion !== version) throw new Error(`Bundle version ${plistVersion} != ${version}`);
    } else if (kind === 'linux') {
      const image = one(artifacts, file => file.endsWith('.AppImage'), 'AppImage');
      run(image, ['--appimage-extract'], scratch);
      format = 'ELF';
      expectedArch ||= arch();
    } else if (kind === 'windows') {
      const installer = one(artifacts, file => file.endsWith('-setup.exe'), 'NSIS installer');
      const standard7z = 'C:\\Program Files\\7-Zip\\7z.exe';
      run(process.env.RELEASE_7ZIP || (existsSync(standard7z) ? standard7z : '7z'), ['x', '-y', `-o${scratch}`, installer]);
      format = 'PE';
      if (!['x64', 'arm64'].includes(expectedArch)) throw new Error('Windows target architecture required');
    } else throw new Error(`Unknown platform ${kind}`);
    const extracted = files(scratch);
    const executables = packagedExecutables(extracted);
    const { app, cli, server } = executables;
    const imageManifest = checkComponentManifest(extracted, executables, kind);
    for (const executable of [app, cli, server]) assertMachine(readFileSync(executable), expectedArch, format);
    if (kind === 'windows') {
      for (const executable of [app, cli, server]) {
        const missing = redistributableImports(peImports(readFileSync(executable)));
        if (missing.length) throw new Error(`${path.basename(executable)} needs DLLs a clean Windows lacks: ${missing.join(', ')}`);
      }
    }
    checkContents(readFileSync(app), readFileSync(server), sha, extracted);
    one(extracted, file => file.endsWith(`${path.sep}dist${path.sep}index.html`), 'frontend entry point');
    if (kind === 'linux') {
      const deb = one(artifacts, file => file.endsWith('.deb'), 'Debian package');
      const debVersion = run('dpkg-deb', ['--field', deb, 'Version']).trim();
      if (debVersion !== version) throw new Error(`Debian version ${debVersion} != ${version}`);
      const debRoot = path.join(scratch, 'deb');
      run('dpkg-deb', ['--extract', deb, debRoot]);
      const debFiles = files(debRoot);
      const packaged = packagedExecutables(debFiles);
      const debManifest = checkComponentManifest(debFiles, packaged, kind);
      const stage = path.join(root, 'target/domios-package');
      const stagedManifest = validateManifest(JSON.parse(readFileSync(path.join(stage, 'server-component.json'), 'utf8')));
      if (JSON.stringify(debManifest) !== JSON.stringify(stagedManifest) ||
          JSON.stringify({ ...imageManifest, client_identity: stagedManifest.client_identity }) !== JSON.stringify(stagedManifest)) {
        throw new Error('Linux package manifests differ from the frozen stage');
      }
      for (const [label, actual, expected] of [
        ['AppImage server', server, path.join(stage, 'domios-server/domios-server')],
        ['AppImage CLI', cli, path.join(stage, 'cli/codeterm')],
        ['Debian server', packaged.server, path.join(stage, 'domios-server/domios-server')],
        ['Debian CLI', packaged.cli, path.join(stage, 'cli/codeterm')],
        ['Debian client', packaged.app, path.join(path.dirname(path.resolve(directory)), 'domios-app')],
      ]) {
        if (!readFileSync(actual).equals(readFileSync(expected))) throw new Error(`${label} differs from the frozen stage`);
      }
      const imageRoot = path.join(scratch, 'squashfs-root');
      const imageResources = path.join(imageRoot, 'usr/libexec/Domios');
      if (realpathSync(path.join(imageRoot, 'usr/lib/Domios')) !== realpathSync(imageResources)) {
        throw new Error('AppImage resource directory does not resolve to the frozen resources');
      }
      for (const name of ['codeterm', 'domios']) {
        if (!readFileSync(path.join(imageRoot, 'usr/bin', name)).equals(readFileSync(path.join(stage, 'cli', name))) ||
            !readFileSync(path.join(imageResources, 'cli', name)).equals(readFileSync(path.join(stage, 'cli', name)))) {
          throw new Error(`AppImage CLI alias differs from the frozen stage: ${name}`);
        }
      }
      for (const executable of Object.values(packaged)) assertMachine(readFileSync(executable), expectedArch, format);
      checkContents(readFileSync(packaged.app), readFileSync(packaged.server), sha, debFiles);
      one(debFiles, file => file.endsWith(`${path.sep}dist${path.sep}index.html`), 'Debian frontend entry point');
    }
    if (kind === 'windows') {
      const statuses = run(process.env.RELEASE_PWSH || 'pwsh', ['-NoProfile', '-File', path.join(root, 'scripts/release-windows-artifact.ps1'), '-App', app, '-Cli', cli, '-Version', version]);
      console.log(`Authenticode (not required): ${statuses}`);
      if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `Authenticode (not required): ${statuses}\n`);
    }
    const canExecute = canExecuteTarget(expectedArch);
    if (canExecute) {
      const output = run(cli, ['--version']).trim();
      if (!new RegExp(`^domios ${version.replaceAll('.', '\\.')}$$`, 'i').test(output)) throw new Error(`Embedded CLI version mismatch: ${output}`);
    }
    const summary = `${kind}/${expectedArch}: artifact architecture, component digests, source SHA, plugins, resources and version PASS; CLI execution ${canExecute ? 'PASS' : 'SKIPPED (cross-target)'}\n`;
    console.log(summary);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try { smoke(...process.argv.slice(2)); } catch (error) { console.error(`::error::Bundle structural smoke failed: ${error.message}`); process.exitCode = 1; }
}
