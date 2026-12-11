#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

// ============================================================================
// Cross-Platform Entrypoint for Video Studio CLI (`vs`)
// Zero external dependencies; works identically on Windows, macOS, and Linux
// from either the source repo root or packaged `dist-template/video-studio/`.
// ============================================================================

function getMissingFfmpegSentence(platform = process.platform) {
  if (platform === 'win32') {
    return 'FFmpeg/ffprobe is missing on PATH (Video Studio never downloads binaries silently); install it with "winget install Gyan.FFmpeg" and restart your shell.';
  }
  if (platform === 'darwin') {
    return 'FFmpeg/ffprobe is missing on PATH (Video Studio never downloads binaries silently); install it with "brew install ffmpeg" and re-run "vs doctor".';
  }
  return 'FFmpeg/ffprobe is missing on PATH (Video Studio never downloads binaries silently); install it via your OS package manager (e.g. "sudo apt install ffmpeg") and re-run "vs doctor".';
}

function getMissingBrowserSentence() {
  return 'Chromium/Chrome was not found on this machine (Video Studio never downloads browsers silently); install Chrome/Chromium or set VIDEO_STUDIO_CHROMIUM_PATH.';
}

function probeLocalBinary(binName) {
  try {
    const res = spawnSync(binName, ['-version'], {
      encoding: 'utf8',
      timeout: 4000,
      windowsHide: true,
    });
    if (res.error || res.status !== 0) {
      return { available: false, version: null };
    }
    const firstLine = String(res.stdout || '').split(/\r?\n/)[0] || '';
    const m = firstLine.match(/version\s+([0-9]+\.[0-9]+(?:\.[0-9]+)?)/i);
    return { available: true, version: m ? m[1] : firstLine.trim() || 'installed' };
  } catch {
    return { available: false, version: null };
  }
}

function probeLocalBrowser() {
  const envPath = process.env.VIDEO_STUDIO_CHROMIUM_PATH;
  if (envPath && fs.existsSync(envPath)) {
    return { available: true, channel: 'custom', executablePath: envPath };
  }
  const candidates =
    process.platform === 'win32'
      ? [
          { channel: 'chrome', path: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe' },
          { channel: 'chrome', path: 'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe' },
          { channel: 'msedge', path: 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe' },
          { channel: 'msedge', path: 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe' },
        ]
      : process.platform === 'darwin'
        ? [
            { channel: 'chrome', path: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' },
            { channel: 'chromium', path: '/Applications/Chromium.app/Contents/MacOS/Chromium' },
            { channel: 'msedge', path: '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge' },
          ]
        : [
            { channel: 'chrome', path: '/usr/bin/google-chrome' },
            { channel: 'chromium', path: '/usr/bin/chromium' },
            { channel: 'chromium', path: '/usr/bin/chromium-browser' },
          ];

  for (const cand of candidates) {
    try {
      if (fs.existsSync(cand.path)) {
        return { available: true, channel: cand.channel, executablePath: cand.path };
      }
    } catch {
      // ignore permission errors on probe paths
    }
  }

  // Check existing ms-playwright cache without downloading anything
  const cacheDirs = [
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'ms-playwright') : null,
    path.join(os.homedir(), '.cache', 'ms-playwright'),
    path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright'),
  ].filter(Boolean);

  for (const dir of cacheDirs) {
    try {
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory() || !/^chromium(?:_headless_shell)?-\d+$/.test(entry.name)) continue;
        const root = path.join(dir, entry.name);
        const execCandidates = [
          path.join(root, 'chrome-win', 'chrome.exe'),
          path.join(root, 'chrome-win64', 'chrome.exe'),
          path.join(root, 'chrome-linux', 'chrome'),
          path.join(root, 'chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
          path.join(root, 'chrome-mac-arm64', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
        ];
        for (const exe of execCandidates) {
          if (fs.existsSync(exe)) {
            return { available: true, channel: 'playwright-chromium', executablePath: exe };
          }
        }
      }
    } catch {
      // cache dir absent
    }
  }

  return { available: false, channel: null, executablePath: null };
}

function resolveCliModulePath() {
  const selfPath = fileURLToPath(import.meta.url);
  let realSelfPath = selfPath;
  try {
    realSelfPath = fs.realpathSync(selfPath);
  } catch {
    // fallback to original path if symlink resolution fails
  }
  const binDir = path.dirname(realSelfPath);
  const candidates = [
    path.resolve(binDir, '..', 'src', 'cli', 'vs-cli.mjs'),
    path.resolve(binDir, '..', 'cli', 'vs-cli.mjs'),
    path.resolve(binDir, 'vs-cli.mjs'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function isDoctorCommand(argv) {
  const positionals = [];
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (tok === '--') break;
    if (tok === '--help' || tok === '-h') return false;
    if (tok.startsWith('-')) {
      if (['--project', '-p', '--expect-rev', '--actor-kind', '--actor-name', '--actor-tab', '--actor-task', '--workspace'].includes(tok)) {
        i += 1;
      }
      continue;
    }
    positionals.push(tok);
  }
  return positionals[0] === 'doctor';
}

function buildMissingToolHints(ffmpeg, ffprobe, browser) {
  const hints = [];
  if (!ffmpeg?.available || !ffprobe?.available) {
    hints.push(getMissingFfmpegSentence());
  }
  if (!browser?.available) {
    hints.push(getMissingBrowserSentence());
  }
  return hints;
}

async function main() {
  // Never trigger silent browser downloads from CLI invocations
  if (!process.env.PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD) {
    process.env.PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD = '1';
  }

  const cliPath = resolveCliModulePath();
  if (!cliPath) {
    process.stderr.write(
      'Video Studio CLI module (src/cli/vs-cli.mjs) was not found alongside bin/vs.mjs; re-install or re-package the video-studio app.\n',
    );
    return 1;
  }

  const { runCli } = await import(pathToFileURL(cliPath).href);
  const argv = process.argv.slice(2);

  if (!isDoctorCommand(argv)) {
    return await runCli(argv);
  }

  const jsonMode = argv.includes('--json');
  let outBuf = '';
  let errBuf = '';
  const code = await runCli(argv, {
    stdout: (chunk) => {
      outBuf += String(chunk);
    },
    stderr: (chunk) => {
      errBuf += String(chunk);
    },
    env: process.env,
  });

  if (code === 0) {
    if (jsonMode) {
      try {
        const parsed = JSON.parse(outBuf);
        const hints = buildMissingToolHints(parsed.ffmpeg, parsed.ffprobe, parsed.browser);
        const enriched = hints.length > 0 ? { ...parsed, hints } : parsed;
        process.stdout.write(JSON.stringify(enriched, null, 2) + '\n');
        return 0;
      } catch {
        process.stdout.write(outBuf);
        return 0;
      }
    }

    process.stdout.write(outBuf);
    const missingFfmpeg = /ffmpeg:\s+MISSING/i.test(outBuf) || /ffprobe:\s+MISSING/i.test(outBuf);
    const missingBrowser = /browser:\s+MISSING/i.test(outBuf);
    if (missingFfmpeg) {
      process.stdout.write(`hint:     ${getMissingFfmpegSentence()}\n`);
    }
    if (missingBrowser) {
      process.stdout.write(`hint:     ${getMissingBrowserSentence()}\n`);
    }
    return 0;
  }

  // Backend unreachable: still report local FFmpeg/ffprobe/Chromium readiness with 1-sentence hints
  const ffmpeg = probeLocalBinary('ffmpeg');
  const ffprobe = probeLocalBinary('ffprobe');
  const browser = probeLocalBrowser();
  const hints = buildMissingToolHints(ffmpeg, ffprobe, browser);
  let rawErr = (errBuf || outBuf || '').trim();
  if (jsonMode && rawErr.startsWith('{')) {
    try {
      const parsedErr = JSON.parse(rawErr);
      if (typeof parsedErr?.error === 'string' && parsedErr.error.trim()) {
        rawErr = parsedErr.error.trim();
      }
    } catch {
      // keep rawErr
    }
  }
  const backendError = (rawErr || 'Video Studio backend is not running; launch video-studio in Domios or set DOMIOS_APP_URL.')
    .replace(/\s+/g, ' ')
    .trim();

  if (jsonMode) {
    const report = {
      ok: false,
      error: backendError,
      apiBase: null,
      ffmpeg,
      ffprobe,
      browser,
      hints,
    };
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  } else {
    const lines = [
      `backend:  NOT RUNNING (${backendError})`,
      `ffmpeg:   ${ffmpeg.available ? ffmpeg.version : 'MISSING'}`,
      `ffprobe:  ${ffprobe.available ? ffprobe.version : 'MISSING'}`,
      `browser:  ${browser.available ? browser.channel : 'MISSING'}`,
      ...hints.map((h) => `hint:     ${h}`),
    ];
    process.stderr.write(lines.join('\n') + '\n');
  }
  return code || 1;
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    const msg = String(err?.message || 'Unexpected Video Studio CLI error.')
      .replace(/\s+/g, ' ')
      .trim();
    process.stderr.write(`${msg}\n`);
    process.exit(1);
  });
