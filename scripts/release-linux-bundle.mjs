import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { validateManifest } from './package-server-component-manifest.mjs';

const [bundleRoot, target, signing, selection] = process.argv.slice(2);
if (process.platform !== 'linux' || !bundleRoot || !['x86_64-unknown-linux-gnu', 'aarch64-unknown-linux-gnu'].includes(target) ||
    !['signed', 'unsigned'].includes(signing) || !selection ||
    selection.split(',').some(kind => !['deb', 'appimage'].includes(kind))) throw new Error('Expected Linux bundle root, target, signing mode and package selection');
const selected = new Set(selection.split(','));

const hash = file => createHash('sha256').update(readFileSync(file)).digest('hex');
const stage = path.resolve('target/domios-package');
const manifest = validateManifest(JSON.parse(readFileSync(path.join(stage, 'server-component.json'), 'utf8')));
const server = path.join(stage, 'domios-server/domios-server');
const cli = path.join(stage, 'cli/codeterm');
const client = path.join(path.dirname(path.resolve(bundleRoot)), 'domios-app');
if (manifest.server_executable !== 'domios-server/domios-server' || manifest.server_sha256 !== hash(server) ||
    manifest.client_identity.kind !== 'sha256' || manifest.client_identity.sha256 !== hash(client) ||
    hash(cli) !== hash(path.join(stage, 'cli/domios'))) throw new Error('Frozen Linux stage does not match its component manifest');

const imageDir = path.resolve(bundleRoot, 'appimage');
if (selected.has('appimage')) {
  const images = readdirSync(imageDir).filter(name => name.endsWith('.AppImage'));
  if (images.length !== 1) throw new Error('Expected one provisional AppImage');
  const image = path.join(imageDir, images[0]);
  const appDir = path.join(imageDir, 'Domios.AppDir');
  const originalResources = path.join(appDir, 'usr/lib/Domios');
  const resources = path.join(appDir, 'usr/libexec/Domios');
  const app = path.join(appDir, 'usr/bin/domios-app');
  if (!lstatSync(originalResources).isDirectory() || !lstatSync(app).isFile() || existsSync(resources)) {
    throw new Error('Unexpected Tauri AppDir layout');
  }
  rmSync(image);
  rmSync(originalResources, { recursive: true });
  mkdirSync(path.dirname(resources), { recursive: true });
  cpSync(stage, resources, { recursive: true, errorOnExist: true, force: false });
  symlinkSync('../libexec/Domios', originalResources);
  for (const name of ['codeterm', 'domios']) {
    const targetCli = path.join(resources, 'cli', name);
    if (!lstatSync(targetCli).isFile()) throw new Error('Missing staged CLI binary: ' + name);
    const alias = path.join(appDir, 'usr/bin', name);
    if (existsSync(alias)) rmSync(alias);
    symlinkSync(`../libexec/Domios/cli/${name}`, alias);
  }
  const cache = process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache');
  const tools = path.join(cache, 'tauri');
  const arch = target.startsWith('aarch64-') ? 'aarch64' : 'x86_64';
  const linuxdeploy = path.join(tools, `linuxdeploy-07333c6-${arch}.AppImage`);
  const plugin = path.join(tools, 'linuxdeploy-plugin-appimage.AppImage');
  if (!existsSync(linuxdeploy) || !existsSync(plugin)) throw new Error('Pinned Tauri AppImage tools are unavailable');
  const env = { ...process.env, NO_STRIP: 'true', APPIMAGE_EXTRACT_AND_RUN: '1', ARCH: arch };
  execFileSync(linuxdeploy, ['--appimage-extract-and-run', '--appdir', appDir], {
    env: { ...env, LINUXDEPLOY_PLUGIN_MODE: '1' }, stdio: 'inherit', timeout: 600_000,
  });
  if (hash(path.join(resources, 'domios-server/domios-server')) !== manifest.server_sha256 ||
      hash(path.join(resources, 'cli/codeterm')) !== hash(cli) || hash(path.join(resources, 'cli/domios')) !== hash(cli)) {
    throw new Error('AppImage assembly mutated the frozen server or CLI');
  }
  const finalManifest = validateManifest({ ...manifest, client_identity: { kind: 'sha256', sha256: hash(app) } });
  writeFileSync(path.join(resources, 'server-component.json'), JSON.stringify(finalManifest, null, 2) + '\n');
  const temporary = image + '.partial.AppImage';
  if (existsSync(temporary)) throw new Error('Refusing to overwrite an unfinished AppImage');
  execFileSync(plugin, ['--appimage-extract-and-run', '--appdir', appDir], {
    env: { ...env, OUTPUT: temporary }, stdio: 'inherit', timeout: 600_000,
  });
  if (!lstatSync(temporary).isFile()) throw new Error('AppImage output is missing');
  renameSync(temporary, image);
}

if (signing === 'signed') {
  const version = JSON.parse(readFileSync('package.json', 'utf8')).version;
  const env = { ...process.env };
  if (env.TAURI_SIGNING_PRIVATE_KEY_PATH) delete env.TAURI_SIGNING_PRIVATE_KEY;
  const packages = [...selected].flatMap(kind => {
    const directory = path.resolve(bundleRoot, kind);
    const matches = existsSync(directory) ? readdirSync(directory).filter(name => name.endsWith(kind === 'deb' ? '.deb' : '.AppImage')) : [];
    if (matches.length !== 1) throw new Error(`Expected one ${kind} package to sign`);
    return [path.join(directory, matches[0])];
  });
  for (const file of packages) {
    try { execFileSync('pnpm', ['tauri', 'signer', 'sign', '--app-version', version, file], { env, stdio: 'pipe', timeout: 120_000 }); }
    catch (error) { throw new Error(`Linux updater signing failed (exit ${error.status ?? 'unknown'})`); }
  }
}
