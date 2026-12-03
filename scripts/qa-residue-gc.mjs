// Caller: scripts/cache-retention.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadRetentionConfig } from './cache-retention-config.mjs';
import { inspectInstanceProcesses } from './dev-instance-inspect.mjs';
import { readRecord } from './dev-named-target.mjs';

const DAY_MS = 86_400_000;
const INSTANCE_RESIDUE_SUBDIRS = ['fastembed_cache', 'frontend-bundles', 'cache', 'logs', 'crashes', 'pdb'];
const WINDOWS_WEBVIEW_RESIDUE_PATHS = [
  'EBWebView/Crashpad/reports',
  'EBWebView/Crashpad/attachments',
  'EBWebView/ShaderCache',
  'EBWebView/GPUPersistentCache',
  'EBWebView/component_crx_cache',
  'EBWebView/extensions_crx_cache',
  'EBWebView/Default/Cache',
  'EBWebView/Default/Code Cache',
  'EBWebView/Default/GPUCache',
  'EBWebView/Default/DawnGraphiteCache',
  'EBWebView/Default/DawnWebGPUCache',
  'EBWebView/Default/Service Worker/CacheStorage',
  'EBWebView/Default/Service Worker/ScriptCache',
  'EBWebView/Default/LOG',
  'EBWebView/Default/LOG.old',
  'EBWebView/Default/favorites_diagnostic.log',
  'EBWebView/Default/settings_diagnostic.log',
];
const UNIX_WEBVIEW_RESIDUE_PATHS = [
  'Cache',
  'Code Cache',
  'GPUCache',
  'Crashpad/reports',
  'Crashpad/attachments',
  'logs',
  'crashes',
];

const normalizeName = (value, platform = process.platform) => (platform === 'win32' ? value.toLowerCase() : value);

function noLinks(target) {
  if (!target || !path.isAbsolute(target)) throw new Error(`unsafe relative or empty path: ${target}`);
  let cursor = path.resolve(target);
  while (true) {
    if (fs.lstatSync(cursor).isSymbolicLink()) throw new Error(`unsafe link/junction: ${cursor}`);
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
}

function inspectTree(target) {
  noLinks(target);
  let bytes = 0;
  let newestFile = 0;
  let fileCount = 0;
  const rootStat = fs.lstatSync(target);
  if (!rootStat.isDirectory()) {
    return { bytes: rootStat.size, newest: rootStat.mtimeMs, fileCount: 1 };
  }
  const stack = [target];
  while (stack.length) {
    const current = stack.pop();
    for (const entry of fs.readdirSync(current)) {
      const full = path.join(current, entry);
      const stat = fs.lstatSync(full);
      if (stat.isSymbolicLink()) throw new Error(`unsafe nested link/junction: ${full}`);
      if (stat.isDirectory()) {
        stack.push(full);
      } else {
        bytes += stat.size;
        fileCount += 1;
        if (stat.mtimeMs > newestFile) newestFile = stat.mtimeMs;
      }
    }
  }
  return { bytes, newest: fileCount > 0 ? newestFile : rootStat.mtimeMs, fileCount };
}

function removeTreeSafe(target) {
  noLinks(target);
  const rootStat = fs.lstatSync(target);
  if (!rootStat.isDirectory()) {
    fs.unlinkSync(target);
    return;
  }
  const dirs = [];
  const stack = [target];
  while (stack.length) {
    const current = stack.pop();
    dirs.push(current);
    for (const entry of fs.readdirSync(current)) {
      const full = path.join(current, entry);
      const stat = fs.lstatSync(full);
      if (stat.isSymbolicLink()) throw new Error(`unsafe nested link/junction: ${full}`);
      if (stat.isDirectory()) stack.push(full);
      else fs.unlinkSync(full);
    }
  }
  for (let index = dirs.length - 1; index >= 0; index -= 1) {
    fs.rmdirSync(dirs[index]);
  }
}

function readConfigApiPort(instanceDir) {
  const configFile = path.join(instanceDir, 'config.toml');
  try {
    if (!fs.existsSync(configFile) || fs.lstatSync(configFile).isSymbolicLink()) return null;
    const text = fs.readFileSync(configFile, 'utf8');
    let inApi = false;
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.replace(/#.*$/, '').trim();
      if (!line) continue;
      if (line.startsWith('[')) {
        inApi = /^\[api\]$/i.test(line);
        continue;
      }
      if (!inApi) continue;
      const match = /^port\s*=\s*(\d+)$/i.exec(line);
      if (match) return Number(match[1]);
    }
  } catch {}
  return null;
}

function lockFileHeld(lockFile, python, runner) {
  if (!fs.existsSync(lockFile)) return false;
  if (fs.lstatSync(lockFile).isSymbolicLink()) return true;
  if (!python) return true;
  const helper = fileURLToPath(new URL('./cargo-build-gc.py', import.meta.url));
  const result = runner(python, [helper, '--probe-lock', lockFile], { encoding: 'utf8', windowsHide: true, timeout: 10_000 });
  if (result.status !== 0) return true;
  try {
    return JSON.parse(result.stdout).status !== 'free';
  } catch {
    return true;
  }
}

function profileRoots({ home, platform = process.platform, env = process.env }) {
  if (platform === 'win32') {
    const local = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    return fs.existsSync(local) ? [local] : [];
  }
  if (platform === 'darwin') {
    return [path.join(home, 'Library', 'Caches'), path.join(home, 'Library', 'WebKit')].filter((dir) => fs.existsSync(dir));
  }
  const cacheHome = env.XDG_CACHE_HOME || path.join(home, '.cache');
  return fs.existsSync(cacheHome) ? [cacheHome] : [];
}

function isInstanceLive(instance, snapshot, python, runner) {
  const retained = instance.record?.nativeClient?.snapshot?.client_process;
  if (retained) {
    const current = snapshot.processes.find((row) => row.pid === retained.pid);
    const reused = Boolean(current?.created) && current.created !== retained.created;
    if (current && !reused) return true;
  }
  for (const port of instance.ports) {
    if (port === 7685) return true;
    if (snapshot.listeners.some((row) => row.port === port)) return true;
  }
  if (lockFileHeld(path.join(instance.dir, '.dev-launch.lock'), python, runner)) return true;
  return false;
}

function collectInstanceResidueTargets(instanceDir) {
  const targets = [];
  for (const name of INSTANCE_RESIDUE_SUBDIRS) {
    const full = path.join(instanceDir, name);
    if (fs.existsSync(full)) targets.push(full);
  }
  for (const entry of fs.readdirSync(instanceDir, { withFileTypes: true })) {
    if (entry.isFile() && /\.(pdb|log)$/i.test(entry.name)) {
      targets.push(path.join(instanceDir, entry.name));
    }
  }
  return targets;
}

function collectProfileResidueTargets(profileDir, platform) {
  const relativePaths = platform === 'win32' ? WINDOWS_WEBVIEW_RESIDUE_PATHS : UNIX_WEBVIEW_RESIDUE_PATHS;
  return relativePaths
    .map((relative) => path.join(profileDir, relative))
    .filter((full) => fs.existsSync(full));
}

export function trimQaResidue({
  gateway = null,
  home = os.homedir(),
  platform = process.platform,
  env = process.env,
  now = Date.now(),
  dryRun = false,
  configPath,
  inspect = inspectInstanceProcesses,
  runner = spawnSync,
  log = (message) => console.log(`[qa-residue-gc] ${message}`),
} = {}) {
  const config = loadRetentionConfig({ configPath, gateway, env });
  const ttlMs = config.qaResidueTtlDays * DAY_MS;
  const protectedSlugs = new Set(config.protectedDevInstances.map((name) => normalizeName(name, platform)));
  const protectedDotNames = new Set(config.protectedDevInstances.map((name) => normalizeName(name.replaceAll('-', '.'), platform)));

  if (!fs.existsSync(home)) return 0;
  noLinks(home);

  const python = ['python3', 'python'].find((program) => runner(program, ['--version'], { encoding: 'utf8', windowsHide: true }).status === 0);
  const instances = [];
  const allPorts = new Set();

  for (const entry of fs.readdirSync(home, { withFileTypes: true })) {
    const match = /^\.domios-dev-(.+)$/.exec(entry.name);
    if (!match || !entry.isDirectory()) continue;
    const dir = path.join(home, entry.name);
    if (fs.lstatSync(dir).isSymbolicLink()) {
      log(`skipped symlinked instance dir: ${dir}`);
      continue;
    }
    const slug = match[1];
    const record = readRecord(path.join(dir, 'dev-build-provenance.json'));
    const ports = new Set();
    const recordPort = Number(record?.instance?.apiPort);
    if (Number.isInteger(recordPort) && recordPort > 0 && recordPort <= 65535) ports.add(recordPort);
    const configPort = readConfigApiPort(dir);
    if (Number.isInteger(configPort) && configPort > 0 && configPort <= 65535) ports.add(configPort);
    for (const port of ports) allPorts.add(port);
    instances.push({
      slug,
      slugKey: normalizeName(slug, platform),
      dotKey: normalizeName(slug.replaceAll('-', '.'), platform),
      identifierKey: record?.instance?.identifier ? normalizeName(record.instance.identifier, platform) : null,
      dir,
      record,
      ports: [...ports],
      live: false,
      protected: protectedSlugs.has(normalizeName(slug, platform)) || (record?.instance?.name && protectedSlugs.has(normalizeName(record.instance.name, platform))),
    });
  }

  let snapshot;
  try {
    snapshot = inspect('Inspect', { ports: [...allPorts] });
    if (!Array.isArray(snapshot?.processes) || !Array.isArray(snapshot?.listeners)) {
      throw new Error('invalid process inspection snapshot');
    }
  } catch (error) {
    throw new Error(`QA residue sweep refused; DEV liveness inspection unavailable: ${error.message}`);
  }

  for (const instance of instances) {
    instance.live = isInstanceLive(instance, snapshot, python, runner);
  }

  let reclaimed = 0;

  for (const instance of instances) {
    if (instance.protected) {
      log(`protected instance: ${instance.slug}`);
      continue;
    }
    if (instance.live) {
      log(`running instance protected: ${instance.slug}`);
      continue;
    }
    try {
      const info = inspectTree(instance.dir);
      if (now - info.newest < ttlMs) continue;
      const targets = collectInstanceResidueTargets(instance.dir);
      const existingNames = new Set(fs.readdirSync(instance.dir));
      let sweptHere = 0;
      for (const target of targets) {
        const targetInfo = inspectTree(target);
        log(`${dryRun ? 'would reclaim' : 'reclaim'} ${targetInfo.bytes} bytes: ${target}`);
        if (!dryRun) removeTreeSafe(target);
        reclaimed += targetInfo.bytes;
        sweptHere += 1;
        existingNames.delete(path.basename(target));
      }
      if (existingNames.size === 0) {
        log(`${dryRun ? 'would remove empty residue dir' : 'removed empty residue dir'}: ${instance.dir}`);
        if (!dryRun) fs.rmdirSync(instance.dir);
      } else if (sweptHere > 0) {
        log(`retained instance state in ${instance.dir} (${existingNames.size} entries kept)`);
      }
    } catch (error) {
      log(`skipped ${instance.dir}: ${error.message}`);
    }
  }

  for (const root of profileRoots({ home, platform, env })) {
    try { noLinks(root); } catch (error) { log(`skipped profile root ${root}: ${error.message}`); continue; }
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      const match = /^com\.domios\.dev\.(.+)$/i.exec(entry.name);
      if (!match || !entry.isDirectory()) continue;
      const profileDir = path.join(root, entry.name);
      if (fs.lstatSync(profileDir).isSymbolicLink()) {
        log(`skipped symlinked profile dir: ${profileDir}`);
        continue;
      }
      const suffixKey = normalizeName(match[1], platform);
      const entryKey = normalizeName(entry.name, platform);
      if (protectedDotNames.has(suffixKey)) {
        log(`protected profile: ${entry.name}`);
        continue;
      }
      const owner = instances.find((instance) => instance.dotKey === suffixKey || instance.identifierKey === entryKey);
      if (owner?.protected) {
        log(`protected profile: ${entry.name}`);
        continue;
      }
      if (owner?.live) {
        log(`running profile protected: ${entry.name}`);
        continue;
      }
      if (platform === 'win32' && lockFileHeld(path.join(profileDir, 'EBWebView', 'Default', 'LOCK'), python, runner)) {
        log(`active WebView2 profile protected: ${entry.name}`);
        continue;
      }
      try {
        const info = inspectTree(profileDir);
        if (now - info.newest < ttlMs) continue;
        if (!owner) {
          // Instance directory is gone entirely, so the orphaned WebView2 profile can be removed whole.
          log(`${dryRun ? 'would reclaim orphaned profile' : 'reclaim orphaned profile'} ${info.bytes} bytes: ${profileDir}`);
          if (!dryRun) removeTreeSafe(profileDir);
          reclaimed += info.bytes;
        } else {
          for (const target of collectProfileResidueTargets(profileDir, platform)) {
            const targetInfo = inspectTree(target);
            log(`${dryRun ? 'would reclaim profile cache' : 'reclaim profile cache'} ${targetInfo.bytes} bytes: ${target}`);
            if (!dryRun) removeTreeSafe(target);
            reclaimed += targetInfo.bytes;
          }
        }
      } catch (error) {
        log(`skipped ${profileDir}: ${error.message}`);
      }
    }
  }

  log(`${dryRun ? 'would reclaim' : 'reclaimed'} ${reclaimed} bytes from QA residue (TTL ${config.qaResidueTtlDays}d)`);
  return reclaimed;
}
