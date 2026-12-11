#!/usr/bin/env node
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// ============================================================================
// Video Studio Team-Template App Packager (COD-3380 / Domios 1.24)
// Outputs a self-contained, zero-node_modules, <10 MB bundle into:
//   dist-template/video-studio/
// ============================================================================

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

const MAX_BUNDLE_BYTES = 10 * 1024 * 1024; // 10 MB ceiling

const MANIFEST = {
  schema: 'domios.app.manifest/1',
  slug: 'video-studio',
  title: 'Video Studio',
  description: 'Multi-track video editor, HTML overlay & shot-slot studio',
  icon: 'film',
  entry: 'index.html',
  skill: 'SKILL.md',
  skillSlug: 'video-studio',
  cli: 'vs',
  cliHelp: 'vs --help',
  when: [
    'edit, cut, or assemble video timelines',
    'add HTML captions, word-highlight subtitles, titles, or lower thirds',
    'lay out shot slots, generation placeholders, blends, or rough cuts',
    'export video for Reels, Shorts, YouTube 16:9, Instagram 4:5, Square 1:1, or Threads',
  ],
  bundledByTeam: 'video-studio',
  readOnly: true,
  forkHint: 'Run `domios app fork video-studio` to customize this bundled app.',
  installableScopes: ['team', 'general'],
  openHandles: [
    'render_progress',
    'scene_register',
    'timeline_sync',
    'region_feedback',
    'generation',
    'open_project',
  ],
  backend: {
    command: 'node',
    args: ['server/index.mjs', '--workspace', '${WORKSPACE_DIR}'],
    mount: '/api',
    healthPath: '/api/health',
  },
};

// Generic structural leak guards (zero personal names or machine literals in this script itself)
const STRICT_FORBIDDEN_PATTERNS = [
  { label: 'windows-user-path', regex: /[A-Z]:[/\\](?:Users|Developer)[/\\][^/\\\s"']+/i },
  { label: 'macos-user-path', regex: /\/Users\/[A-Za-z0-9._-]+\// },
  { label: 'linux-home-path', regex: /\/home\/[A-Za-z0-9._-]+\// },
  { label: 'tailnet-host', regex: /\.ts\.net\b/i },
  { label: 'ephemeral-dev-port', regex: /127\.0\.0\.1:5\d{4}\b/ },
  { label: 'hardcoded-gpu-model', regex: /\bRTX\s*\d{4}\b/i },
  { label: 'dev-app-id', regex: /\bapp_[0-9a-f]{8}\b/i },
];

// High-signal leak patterns applied even to compiled JS/server artifacts
const BUNDLE_ARTIFACT_FORBIDDEN_PATTERNS = [
  { label: 'windows-user-path', regex: /[A-Z]:[/\\](?:Users|Developer)[/\\][^/\\\s"']+/i },
  { label: 'tailnet-host', regex: /\.ts\.net\b/i },
  { label: 'hardcoded-gpu-model', regex: /\bRTX\s*\d{4}\b/i },
  { label: 'dev-app-id', regex: /\bapp_[0-9a-f]{8}\b/i },
];

function parseFlags(argv) {
  const opts = {
    skipBuild: false,
    verifyEmptyWorkspace: false,
    outDir: path.join(REPO_ROOT, 'dist-template', 'video-studio'),
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--skip-build') {
      opts.skipBuild = true;
    } else if (arg === '--verify-empty-workspace') {
      opts.verifyEmptyWorkspace = true;
    } else if (arg === '--out' && argv[i + 1]) {
      opts.outDir = path.resolve(argv[++i]);
    } else if (arg.startsWith('--out=')) {
      opts.outDir = path.resolve(arg.slice('--out='.length));
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        [
          'Usage: node scripts/package-template-app.mjs [options]',
          '',
          'Options:',
          '  --skip-build               Package existing dist/ artifacts without running pnpm build',
          '  --verify-empty-workspace   Boot packaged server in an empty temp dir and verify API + vs doctor',
          '  --out <dir>                Override output folder (default: dist-template/video-studio)',
        ].join('\n'),
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

function hasBuiltDist() {
  return (
    fs.existsSync(path.join(REPO_ROOT, 'dist', 'index.html')) &&
    fs.existsSync(path.join(REPO_ROOT, 'dist', 'assets')) &&
    fs.existsSync(path.join(REPO_ROOT, 'dist', 'server', 'index.mjs'))
  );
}

function runPnpmBuild() {
  console.log('[package-template-app] Running pnpm build...');
  const cmd = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
  const res = spawnSync(cmd, ['build'], {
    cwd: REPO_ROOT,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
  if (res.status !== 0) {
    throw new Error(`pnpm build failed with exit code ${res.status ?? 1}`);
  }
}

async function copyFileEnsureDir(src, dest, { normalizeLf = false, executable = false } = {}) {
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  if (normalizeLf) {
    const raw = await fsp.readFile(src, 'utf8');
    await fsp.writeFile(dest, raw.replace(/\r\n/g, '\n'), 'utf8');
  } else {
    await fsp.copyFile(src, dest);
  }
  if (executable && process.platform !== 'win32') {
    await fsp.chmod(dest, 0o755);
  }
}

async function copyDirFiltered(srcDir, destDir, predicate = () => true) {
  await fsp.mkdir(destDir, { recursive: true });
  const entries = await fsp.readdir(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (!predicate(entry, srcPath)) continue;
    if (entry.isDirectory()) {
      await copyDirFiltered(srcPath, destPath, predicate);
    } else if (entry.isFile()) {
      await fsp.copyFile(srcPath, destPath);
    }
  }
}

async function walkBundle(dirPath, baseDir = dirPath) {
  const results = [];
  const entries = await fsp.readdir(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dirPath, entry.name);
    const rel = path.relative(baseDir, full).replace(/\\/g, '/');
    if (entry.isDirectory()) {
      results.push({ type: 'dir', rel, full, size: 0 });
      results.push(...(await walkBundle(full, baseDir)));
    } else if (entry.isFile()) {
      const st = await fsp.stat(full);
      results.push({ type: 'file', rel, full, size: st.size });
    }
  }
  return results;
}

async function verifyPackagedBundle(outDir) {
  const entries = await walkBundle(outDir);
  const dirs = entries.filter((e) => e.type === 'dir');
  const files = entries.filter((e) => e.type === 'file');

  // 1. Forbidden directories & files
  const forbiddenDirs = dirs.filter((d) =>
    /(^|\/)(node_modules|projects|media|renders|film|\.git)(\/|$)/.test(d.rel),
  );
  if (forbiddenDirs.length > 0) {
    throw new Error(
      `Forbidden directories found in template bundle: ${forbiddenDirs.map((d) => d.rel).join(', ')}`,
    );
  }

  const forbiddenFiles = files.filter(
    (f) =>
      f.rel.endsWith('.map') ||
      f.rel.endsWith('.log') ||
      path.basename(f.rel) === '.vs-context.json' ||
      path.basename(f.rel) === 'studio.config.json',
  );
  if (forbiddenFiles.length > 0) {
    throw new Error(
      `Forbidden files found in template bundle: ${forbiddenFiles.map((f) => f.rel).join(', ')}`,
    );
  }

  // 2. Required files present
  const relFileSet = new Set(files.map((f) => f.rel));
  const required = [
    'domios-app.json',
    'manifest.json',
    'index.html',
    'server/index.mjs',
    'bin/vs.mjs',
    'src/cli/vs-cli.mjs',
    'SKILL.md',
    'docs/TIMELINE-FORMAT.md',
  ];
  for (const req of required) {
    if (!relFileSet.has(req)) {
      throw new Error(`Required packaged file missing: ${req}`);
    }
  }

  const assetFiles = files.filter((f) => f.rel.startsWith('assets/'));
  if (assetFiles.length === 0) {
    throw new Error('Packaged bundle is missing UI assets under assets/');
  }
  const starterManifests = files.filter(
    (f) => f.rel.startsWith('starters/overlays/') && f.rel.endsWith('/overlay.json'),
  );
  if (starterManifests.length === 0) {
    throw new Error('Packaged bundle is missing overlay starters under starters/overlays/');
  }

  // 3. Size budget (< 10 MB)
  const totalBytes = files.reduce((acc, f) => acc + f.size, 0);
  if (totalBytes >= MAX_BUNDLE_BYTES) {
    throw new Error(
      `Packaged bundle exceeds 10 MB limit (${(totalBytes / (1024 * 1024)).toFixed(2)} MB).`,
    );
  }

  // 4. Generalization & hardcoded path scan
  const violations = [];
  for (const f of files) {
    const ext = path.extname(f.rel).toLowerCase();
    if (!['.json', '.md', '.mjs', '.js', '.html', '.css'].includes(ext)) continue;
    const isCompiledBundle = f.rel.startsWith('assets/') || f.rel === 'server/index.mjs';
    const rules = isCompiledBundle ? BUNDLE_ARTIFACT_FORBIDDEN_PATTERNS : STRICT_FORBIDDEN_PATTERNS;
    const content = await fsp.readFile(f.full, 'utf8');
    for (const rule of rules) {
      if (rule.regex.test(content)) {
        violations.push(`${f.rel} matched forbidden identifier "${rule.label}"`);
      }
    }
  }
  if (violations.length > 0) {
    throw new Error(`Generalization check failed on packaged bundle:\n  - ${violations.join('\n  - ')}`);
  }

  return { fileCount: files.length, totalBytes, starterCount: starterManifests.length };
}

function getFreeLoopbackPort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

async function waitForHealth(baseUrl, childRef, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (childRef.exitCode !== null) {
      throw new Error(`Packaged server exited early with code ${childRef.exitCode}.`);
    }
    try {
      const res = await fetch(`${baseUrl}/api/health`, { signal: AbortSignal.timeout(1500) });
      if (res.ok) return await res.json();
    } catch {
      // retry until ready
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for packaged server at ${baseUrl}/api/health.`);
}

async function stopChildCleanly(child) {
  if (!child || child.exitCode !== null) return;
  try {
    child.kill('SIGTERM');
  } catch {
    // ignore
  }
  const exited = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), 2500);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve(true);
    });
  });
  if (!exited && child.exitCode === null) {
    try {
      child.kill('SIGKILL');
    } catch {
      // ignore
    }
  }
}

async function verifyEmptyWorkspaceBoot(outDir) {
  const emptyWorkspace = await fsp.mkdtemp(path.join(os.tmpdir(), 'vs-empty-workspace-'));
  const port = await getFreeLoopbackPort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const serverEntry = path.join(outDir, 'server', 'index.mjs');
  const cliEntry = path.join(outDir, 'bin', 'vs.mjs');

  let serverLogs = '';
  const serverEnv = {
    ...process.env,
    DOMIOS_APP_HOST: '127.0.0.1',
    DOMIOS_APP_PORT: String(port),
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: '1',
  };
  delete serverEnv.DOMIOS_APP_URL;

  const child = spawn(process.execPath, [serverEntry, '--workspace', emptyWorkspace], {
    cwd: emptyWorkspace,
    env: serverEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });

  child.stdout.on('data', (d) => {
    serverLogs += d.toString('utf8');
  });
  child.stderr.on('data', (d) => {
    serverLogs += d.toString('utf8');
  });

  try {
    const health = await waitForHealth(baseUrl, child, 15_000);
    if (!health?.ok) {
      throw new Error(`GET /api/health returned non-ok payload: ${JSON.stringify(health)}`);
    }

    const [configRes, projectsRes, startersRes] = await Promise.all([
      fetch(`${baseUrl}/api/config`),
      fetch(`${baseUrl}/api/projects`),
      fetch(`${baseUrl}/api/overlays/starters`),
    ]);

    if (configRes.status !== 200) {
      throw new Error(`GET /api/config returned HTTP ${configRes.status}`);
    }
    const configJson = await configRes.json();
    if (!configJson?.ok || !configJson?.config) {
      throw new Error(`GET /api/config returned invalid payload: ${JSON.stringify(configJson)}`);
    }

    if (projectsRes.status !== 200) {
      throw new Error(`GET /api/projects returned HTTP ${projectsRes.status}`);
    }
    const projectsJson = await projectsRes.json();
    if (!Array.isArray(projectsJson?.projects) || projectsJson.projects.length !== 0) {
      throw new Error(`Expected 0 projects in empty workspace, got: ${JSON.stringify(projectsJson)}`);
    }

    if (startersRes.status !== 200) {
      throw new Error(`GET /api/overlays/starters returned HTTP ${startersRes.status}`);
    }
    const startersJson = await startersRes.json();
    if (!startersJson?.ok || !Array.isArray(startersJson?.starters) || startersJson.starters.length < 3) {
      throw new Error(
        `Expected >=3 bundled overlay starters in empty workspace, got: ${JSON.stringify(startersJson)}`,
      );
    }

    // Also smoke-test packaged bin/vs.mjs doctor against the live empty-workspace server
    const doctorRun = spawnSync(
      process.execPath,
      [cliEntry, 'doctor', '--json', '--workspace', emptyWorkspace],
      {
        cwd: emptyWorkspace,
        env: {
          ...process.env,
          DOMIOS_APP_URL: baseUrl,
          PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: '1',
        },
        encoding: 'utf8',
        timeout: 15_000,
        windowsHide: true,
      },
    );
    if (doctorRun.status !== 0) {
      throw new Error(
        `Packaged bin/vs.mjs doctor failed (exit ${doctorRun.status}): ${doctorRun.stderr || doctorRun.stdout}`,
      );
    }
    const doctorJson = JSON.parse(doctorRun.stdout);
    if (doctorJson.apiBase !== baseUrl) {
      throw new Error(`vs doctor reported unexpected apiBase: ${doctorJson.apiBase}`);
    }

    return {
      baseUrl,
      startersCount: startersJson.starters.length,
      doctorOk: Boolean(doctorJson.ok),
      ffmpegAvailable: Boolean(health.ffmpeg?.available),
      browserAvailable: Boolean(health.browser?.available),
    };
  } catch (err) {
    throw new Error(`${err.message}\nServer logs:\n${serverLogs.trim()}`);
  } finally {
    await stopChildCleanly(child);
    await fsp.rm(emptyWorkspace, { recursive: true, force: true }).catch(() => {});
  }
}

async function main() {
  const opts = parseFlags(process.argv.slice(2));

  if (!opts.skipBuild || !hasBuiltDist()) {
    runPnpmBuild();
  }
  if (!hasBuiltDist()) {
    throw new Error('dist/ build artifacts are missing; run pnpm build before packaging.');
  }

  // Recreate clean output folder
  await fsp.rm(opts.outDir, { recursive: true, force: true });
  await fsp.mkdir(opts.outDir, { recursive: true });

  // Copy UI bundle (excluding *.map source maps to keep bundle compact)
  await copyFileEnsureDir(
    path.join(REPO_ROOT, 'dist', 'index.html'),
    path.join(opts.outDir, 'index.html'),
  );
  await copyDirFiltered(
    path.join(REPO_ROOT, 'dist', 'assets'),
    path.join(opts.outDir, 'assets'),
    (entry) => !entry.name.endsWith('.map'),
  );

  // Copy single-file server bundle
  await copyFileEnsureDir(
    path.join(REPO_ROOT, 'dist', 'server', 'index.mjs'),
    path.join(opts.outDir, 'server', 'index.mjs'),
  );

  // Copy zero-dependency CLI
  await copyFileEnsureDir(
    path.join(REPO_ROOT, 'bin', 'vs.mjs'),
    path.join(opts.outDir, 'bin', 'vs.mjs'),
    { normalizeLf: true, executable: true },
  );
  await copyFileEnsureDir(
    path.join(REPO_ROOT, 'src', 'cli', 'vs-cli.mjs'),
    path.join(opts.outDir, 'src', 'cli', 'vs-cli.mjs'),
    { normalizeLf: true },
  );

  // Copy bundled overlay starters
  await copyDirFiltered(
    path.join(REPO_ROOT, 'starters', 'overlays'),
    path.join(opts.outDir, 'starters', 'overlays'),
  );

  // Copy root SKILL.md and docs/TIMELINE-FORMAT.md
  await copyFileEnsureDir(
    path.join(REPO_ROOT, 'SKILL.md'),
    path.join(opts.outDir, 'SKILL.md'),
    { normalizeLf: true },
  );
  await copyFileEnsureDir(
    path.join(REPO_ROOT, 'docs', 'TIMELINE-FORMAT.md'),
    path.join(opts.outDir, 'docs', 'TIMELINE-FORMAT.md'),
    { normalizeLf: true },
  );

  // Copy root domios-app.json (declares Chat App Embeds under "embeds")
  const domiosAppJsonPath = path.join(REPO_ROOT, 'domios-app.json');
  await copyFileEnsureDir(
    domiosAppJsonPath,
    path.join(opts.outDir, 'domios-app.json'),
    { normalizeLf: true },
  );
  const domiosAppManifest = JSON.parse(await fsp.readFile(domiosAppJsonPath, 'utf8'));

  // Write COD-3380 manifest.json (mirroring declared embeds)
  const manifestOut = {
    ...MANIFEST,
    ...(Array.isArray(domiosAppManifest.embeds) ? { embeds: domiosAppManifest.embeds } : {}),
  };
  await fsp.writeFile(
    path.join(opts.outDir, 'manifest.json'),
    JSON.stringify(manifestOut, null, 2) + '\n',
    'utf8',
  );

  // Verify bundle cleanliness, size, and generalization
  const stats = await verifyPackagedBundle(opts.outDir);
  const sizeMb = (stats.totalBytes / (1024 * 1024)).toFixed(2);
  console.log(
    `[package-template-app] Packaged ${opts.outDir} (${stats.fileCount} files, ${sizeMb} MB, ${stats.starterCount} overlay starters, 0 node_modules).`,
  );

  if (opts.verifyEmptyWorkspace) {
    console.log('[package-template-app] Running empty-workspace boot smoke check...');
    const smoke = await verifyEmptyWorkspaceBoot(opts.outDir);
    console.log(
      `[package-template-app] Empty-workspace smoke check PASSED (${smoke.baseUrl}, starters=${smoke.startersCount}, ffmpeg=${smoke.ffmpegAvailable}, browser=${smoke.browserAvailable}, doctorOk=${smoke.doctorOk}).`,
    );
  }
}

main().catch((err) => {
  console.error(`[package-template-app] ERROR: ${err.message}`);
  process.exit(1);
});
