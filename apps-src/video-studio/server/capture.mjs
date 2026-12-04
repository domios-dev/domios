import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { getSafeAreaForFormat } from './projects.mjs';

let captureWorkspaceDir = process.env.VIDEO_STUDIO_WORKSPACE_DIR || process.cwd();
let cachedChromium = null;

export function setCaptureWorkspaceDir(dir) {
  if (typeof dir === 'string' && dir.trim()) {
    captureWorkspaceDir = path.resolve(dir);
  }
}

async function loadPlaywrightChromium() {
  if (cachedChromium) return cachedChromium;

  // 1. Standard ESM resolution (workspace dev, Vitest, ATP .team bundle after npm ci)
  try {
    const mod = await import('playwright-core');
    if (mod?.chromium) {
      cachedChromium = mod.chromium;
      return cachedChromium;
    }
  } catch {
    // Fall through to workspace fallback
  }

  // 2. Fallback: resolve playwright-core from configured workspace's package.json
  const candidates = [
    captureWorkspaceDir,
    process.env.VIDEO_STUDIO_WORKSPACE_DIR,
    process.cwd(),
  ].filter(Boolean);

  for (const dir of candidates) {
    const pkgJson = path.join(path.resolve(dir), 'package.json');
    if (!fs.existsSync(pkgJson)) continue;
    try {
      const req = createRequire(pkgJson);
      const pw = req('playwright-core');
      if (pw?.chromium) {
        cachedChromium = pw.chromium;
        return cachedChromium;
      }
    } catch {
      // Try next candidate
    }
  }

  throw new Error(
    `Unable to resolve 'playwright-core' from app bundle or workspace (${captureWorkspaceDir}).`,
  );
}

// ============================================================================
// Active Browser Registry (Prevents Orphaned Chromium Processes)
// ============================================================================

const activeBrowsers = new Set();

export function getActiveBrowserCount() {
  return activeBrowsers.size;
}

export async function closeAllBrowsers() {
  const browsers = [...activeBrowsers];
  activeBrowsers.clear();
  await Promise.allSettled(
    browsers.map((browser) => browser.close().catch(() => {})),
  );
}

// ============================================================================
// Host Browser Discovery (Zero Redundant Downloads)
// ============================================================================

let cachedBrowserInfo = null;

function fileExistsSync(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function findPlaywrightChromiumInDir(baseDir) {
  if (!baseDir) return null;
  let entries;
  try {
    entries = fs.readdirSync(baseDir, { withFileTypes: true });
  } catch {
    return null;
  }

  const parseRev = (name) => {
    const m = name.match(/(\d+)$/);
    return m ? Number(m[1]) : 0;
  };

  // Prefer full chromium builds (better WebGL), then headless_shell
  const fullDirs = entries
    .filter((e) => e.isDirectory() && /^chromium-\d+$/.test(e.name))
    .sort((a, b) => parseRev(b.name) - parseRev(a.name));
  const shellDirs = entries
    .filter((e) => e.isDirectory() && /^chromium_headless_shell-\d+$/.test(e.name))
    .sort((a, b) => parseRev(b.name) - parseRev(a.name));

  const candidates = [];
  for (const dir of fullDirs) {
    const root = path.join(baseDir, dir.name);
    candidates.push(
      path.join(root, 'chrome-win', 'chrome.exe'),
      path.join(root, 'chrome-win64', 'chrome.exe'),
      path.join(root, 'chrome-linux', 'chrome'),
      path.join(root, 'chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
    );
  }
  for (const dir of shellDirs) {
    const root = path.join(baseDir, dir.name);
    candidates.push(
      path.join(root, 'chrome-win', 'headless_shell.exe'),
      path.join(root, 'chrome-headless-shell-win64', 'chrome-headless-shell.exe'),
      path.join(root, 'chrome-linux', 'headless_shell'),
    );
  }

  for (const cand of candidates) {
    if (fileExistsSync(cand)) {
      return {
        available: true,
        channel: 'playwright-chromium',
        executablePath: cand,
      };
    }
  }
  return null;
}

export async function discoverBrowser(forceRefresh = false) {
  if (cachedBrowserInfo && !forceRefresh) {
    return cachedBrowserInfo;
  }

  // 1. Explicit env override
  const envPath = process.env.VIDEO_STUDIO_CHROMIUM_PATH;
  if (envPath && fileExistsSync(envPath)) {
    cachedBrowserInfo = {
      available: true,
      channel: 'custom',
      executablePath: envPath,
    };
    return cachedBrowserInfo;
  }

  // 2. Installed ms-playwright cache
  const playwrightCacheDirs = [
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'ms-playwright') : null,
    path.join(os.homedir(), '.cache', 'ms-playwright'),
    path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright'),
  ].filter(Boolean);

  for (const dir of playwrightCacheDirs) {
    const found = findPlaywrightChromiumInDir(dir);
    if (found) {
      cachedBrowserInfo = found;
      return cachedBrowserInfo;
    }
  }

  // 3. System Chrome / Edge
  const systemCandidates = [
    { channel: 'chrome', path: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe' },
    { channel: 'chrome', path: 'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe' },
    { channel: 'msedge', path: 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe' },
    { channel: 'msedge', path: 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe' },
    { channel: 'chrome', path: '/usr/bin/google-chrome' },
    { channel: 'chromium', path: '/usr/bin/chromium' },
    { channel: 'chromium', path: '/usr/bin/chromium-browser' },
    { channel: 'chrome', path: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' },
  ];

  for (const cand of systemCandidates) {
    if (fileExistsSync(cand.path)) {
      cachedBrowserInfo = {
        available: true,
        channel: cand.channel,
        executablePath: cand.path,
      };
      return cachedBrowserInfo;
    }
  }

  cachedBrowserInfo = {
    available: false,
    channel: null,
    executablePath: null,
  };
  return cachedBrowserInfo;
}

// ============================================================================
// Deterministic Paused-Clock render(t) Frame Capture
// ============================================================================

async function launchDeterministicBrowser(browserInfo) {
  if (!browserInfo?.available || !browserInfo.executablePath) {
    throw new Error(
      'No headless Chromium/Chrome/Edge binary available for Playwright capture. Set VIDEO_STUDIO_CHROMIUM_PATH or install Playwright Chromium.',
    );
  }

  const chromium = await loadPlaywrightChromium();
  const browser = await chromium.launch({
    executablePath: browserInfo.executablePath,
    headless: true,
    args: [
      '--use-gl=angle',
      '--enable-webgl',
      '--ignore-gpu-blocklist',
      '--autoplay-policy=no-user-gesture-required',
      '--disable-dev-shm-usage',
      '--font-render-hinting=none',
    ],
  });
  activeBrowsers.add(browser);
  browser.once('disconnected', () => activeBrowsers.delete(browser));
  return browser;
}

function throwIfAborted(signal) {
  if (signal?.aborted) {
    const err = new Error('Capture aborted');
    err.name = 'AbortError';
    throw err;
  }
}

/**
 * Deterministically steps an HTML/WebGL scene via Playwright paused clock and
 * `window.render(t)` (or `window.__STUDIO_RENDER__(t)`), yielding lossless PNG
 * frames to `onFrame(frameIndex, pngBuffer, totalFrames)`.
 *
 * Fails loudly if:
 *  - the scene lacks `window.render` / `window.__STUDIO_RENDER__`
 *  - any uncaught JS exception or `render(t)` rejection occurs
 *  - any `[data-missing-asset="true"]` marker or broken `<img>` is present
 */
export async function captureHtmlSceneFrames({
  sceneUrl,
  width = 1920,
  height = 1080,
  fps = 30,
  startSec = 0,
  durationSec = 1,
  theme = 'dark',
  props = {},
  onFrame,
  signal,
  log = () => {},
}) {
  throwIfAborted(signal);

  const browserInfo = await discoverBrowser();
  const totalFrames = Math.max(1, Math.round(durationSec * fps));
  log(`[capture] launching ${browserInfo.channel} (${width}x${height} @ ${fps}fps, ${totalFrames} frames)`);

  const browser = await launchDeterministicBrowser(browserInfo);
  const onAbort = () => {
    browser.close().catch(() => {});
  };
  if (signal) {
    signal.addEventListener('abort', onAbort, { once: true });
  }

  let context;
  try {
    context = await browser.newContext({
      viewport: { width, height },
      deviceScaleFactor: 1,
      colorScheme: theme === 'light' ? 'light' : 'dark',
    });
    const page = await context.newPage();

    const pageErrors = [];
    page.on('pageerror', (err) => {
      pageErrors.push(err?.stack || err?.message || String(err));
    });
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        log(`[capture:console:error] ${msg.text()}`);
      }
    });

    // Install deterministic paused clock BEFORE page navigation so Date.now(),
    // performance.now(), rAF, and CSS animations cannot drift with wall clock.
    await page.clock.install({ time: Math.round(startSec * 1000) });

    await page.goto(sceneUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    await page.evaluate(async () => {
      if (document.fonts && document.fonts.ready) {
        await document.fonts.ready;
      }
    });

    if (pageErrors.length > 0) {
      throw new Error(`Scene threw an uncaught error on load: ${pageErrors[0]}`);
    }

    const hasRenderer = await page.evaluate(() => {
      return (
        typeof window.__vs?.seek === 'function' ||
        typeof window.__STUDIO_RENDER__ === 'function' ||
        typeof window.render === 'function'
      );
    });
    if (!hasRenderer) {
      throw new Error(
        `Scene at ${sceneUrl} does not expose window.__vs.seek(t), window.render(t), or window.__STUDIO_RENDER__(t)`,
      );
    }

    if (props && Object.keys(props).length > 0) {
      await page.evaluate((sceneProps) => {
        if (typeof window.__vs?.setParams === 'function') {
          window.__vs.setParams(sceneProps);
        }
      }, props);
    }

    for (let frameIdx = 0; frameIdx < totalFrames; frameIdx++) {
      throwIfAborted(signal);
      const tSec = startSec + frameIdx / fps;
      await page.clock.setFixedTime(Math.round(tSec * 1000));

      const diag = await page.evaluate(
        async ({ t, w, h, currentTheme, sceneProps, frame, rate, dur }) => {
          const opts = {
            width: w,
            height: h,
            theme: currentTheme,
            props: sceneProps,
            frame,
            fps: rate,
            durationSec: dur,
          };
          if (typeof window.__vs?.seek === 'function') {
            await window.__vs.seek(t, opts);
          } else {
            const renderFn =
              typeof window.__STUDIO_RENDER__ === 'function'
                ? window.__STUDIO_RENDER__
                : window.render;
            await renderFn(t, opts);
          }

          // Flush WebGL canvases if present
          const canvases = document.querySelectorAll('canvas');
          for (const canvas of canvases) {
            try {
              const gl = canvas.getContext('webgl2') || canvas.getContext('webgl');
              if (gl) gl.finish();
            } catch {
              // 2D canvas
            }
          }

          // Check missing asset markers
          const missingMarkers = Array.from(
            document.querySelectorAll('[data-missing-asset="true"]'),
          ).map((el) => el.getAttribute('data-asset-id') || el.outerHTML.slice(0, 120));

          // Check broken <img> tags
          const brokenImages = Array.from(document.querySelectorAll('img'))
            .filter((img) => !img.complete || img.naturalWidth === 0)
            .map((img) => img.getAttribute('src') || '<img without src>');

          return { missingMarkers, brokenImages };
        },
        {
          t: tSec,
          w: width,
          h: height,
          currentTheme: theme,
          sceneProps: props,
          frame: frameIdx,
          rate: fps,
          dur: durationSec,
        },
      );

      if (pageErrors.length > 0) {
        throw new Error(
          `Scene threw error at frame ${frameIdx} (t=${tSec.toFixed(3)}s): ${pageErrors[0]}`,
        );
      }
      if (diag.missingMarkers.length > 0) {
        throw new Error(
          `Scene produced missing-asset marker at frame ${frameIdx} (t=${tSec.toFixed(3)}s): ${diag.missingMarkers.join(', ')}`,
        );
      }
      if (diag.brokenImages.length > 0) {
        throw new Error(
          `Scene has broken <img> element at frame ${frameIdx} (t=${tSec.toFixed(3)}s): ${diag.brokenImages.join(', ')}`,
        );
      }

      const pngBuffer = await page.screenshot({ type: 'png' });
      throwIfAborted(signal);
      if (onFrame) {
        await onFrame(frameIdx, pngBuffer, totalFrames);
      }
    }

    log(`[capture] completed ${totalFrames} deterministic frames`);
    return { totalFrames, width, height, fps };
  } finally {
    if (signal) {
      signal.removeEventListener('abort', onAbort);
    }
    if (context) {
      await context.close().catch(() => {});
    }
    activeBrowsers.delete(browser);
    await browser.close().catch(() => {});
  }
}

export async function captureSingleSceneFrame({
  sceneUrl,
  width = 1920,
  height = 1080,
  timeSec = 0,
  theme = 'dark',
  props = {},
  outPath,
  signal,
  log = () => {},
}) {
  let captured = null;
  await captureHtmlSceneFrames({
    sceneUrl,
    width,
    height,
    fps: 30,
    startSec: timeSec,
    durationSec: 1 / 30,
    theme,
    props,
    signal,
    log,
    onFrame: async (_idx, pngBuffer) => {
      captured = pngBuffer;
    },
  });
  if (outPath && captured) {
    await fsp.mkdir(path.dirname(outPath), { recursive: true });
    await fsp.writeFile(outPath, captured);
  }
  return captured;
}

/**
 * Samples deterministic camera poses from an HTML/WebGL scene via Playwright
 * (`window.__vs.getCamera(t)`) over `[tIn, tOut]` at `fps`.
 */
export async function sampleSceneCamera({
  sceneUrl,
  tIn = 0,
  tOut = 1,
  fps = 24,
  width = 1920,
  height = 1080,
  theme = 'dark',
  props = {},
  depth = false,
  normals = false,
  signal,
  log = () => {},
}) {
  throwIfAborted(signal);
  const browserInfo = await discoverBrowser();
  const duration = Math.max(1 / fps, tOut - tIn);
  const frameCount = Math.max(1, Math.round(duration * fps));

  const browser = await launchDeterministicBrowser(browserInfo);
  const onAbort = () => browser.close().catch(() => {});
  if (signal) signal.addEventListener('abort', onAbort, { once: true });

  let context;
  try {
    context = await browser.newContext({
      viewport: { width, height },
      deviceScaleFactor: 1,
      colorScheme: theme === 'light' ? 'light' : 'dark',
    });
    const page = await context.newPage();
    await page.clock.install({ time: Math.round(tIn * 1000) });
    await page.goto(sceneUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    await page.evaluate(async () => {
      if (document.fonts && document.fonts.ready) {
        await document.fonts.ready;
      }
    });

    if (props && Object.keys(props).length > 0) {
      await page.evaluate((p) => {
        if (typeof window.__vs?.setParams === 'function') {
          window.__vs.setParams(p);
        }
      }, props);
    }

    const frames = [];
    let hasNativeGetCamera = false;

    for (let i = 0; i < frameCount; i++) {
      throwIfAborted(signal);
      const tSec = Number((tIn + i / fps).toFixed(6));
      await page.clock.setFixedTime(Math.round(tSec * 1000));

      const sample = await page.evaluate(
        async ({ t, w, h, currentTheme, sceneProps, frame, rate, dur }) => {
          const opts = {
            width: w,
            height: h,
            theme: currentTheme,
            props: sceneProps,
            frame,
            fps: rate,
            durationSec: dur,
          };
          if (typeof window.__vs?.seek === 'function') {
            await window.__vs.seek(t, opts);
          } else if (typeof window.__STUDIO_RENDER__ === 'function') {
            await window.__STUDIO_RENDER__(t, opts);
          } else if (typeof window.render === 'function') {
            await window.render(t, opts);
          }

          if (typeof window.__vs?.getCamera === 'function') {
            const cam = await window.__vs.getCamera(t, opts);
            return { native: true, camera: cam };
          }
          // Deterministic planar camera fallback for 2D HTML scenes
          return {
            native: false,
            camera: {
              position: [0, 0, 5],
              target: [0, 0, 0],
              up: [0, 1, 0],
              fov: 45,
              aspect: w / h,
              near: 0.1,
              far: 100,
            },
          };
        },
        {
          t: tSec,
          w: width,
          h: height,
          currentTheme: theme,
          sceneProps: props,
          frame: i,
          rate: fps,
          dur: duration,
        },
      );

      if (sample.native) hasNativeGetCamera = true;
      frames.push({
        frame: i,
        t: tSec,
        ...sample.camera,
      });
    }

    log(`[camera] sampled ${frames.length} camera frames (native=${hasNativeGetCamera})`);
    return {
      schemaVersion: 'video-studio.camera/1',
      tIn,
      tOut,
      fps,
      width,
      height,
      frameCount: frames.length,
      nativeCamera: hasNativeGetCamera,
      passes: { depth: Boolean(depth), normals: Boolean(normals) },
      frames,
    };
  } finally {
    if (signal) signal.removeEventListener('abort', onAbort);
    if (context) await context.close().catch(() => {});
    activeBrowsers.delete(browser);
    await browser.close().catch(() => {});
  }
}

// ============================================================================
// HTML Overlay Alpha Capture & Validation (Zero External Network, Deterministic)
// ============================================================================

const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

function isAllowedLocalOverlayUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    if (u.protocol === 'file:' || u.protocol === 'data:' || u.protocol === 'blob:' || u.protocol === 'about:') {
      return true;
    }
    if ((u.protocol === 'http:' || u.protocol === 'https:') && LOCAL_HOSTS.has(u.hostname.toLowerCase())) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function checkOverlayHtmlStatic(htmlText) {
  const errors = [];
  const text = String(htmlText || '');
  if (/https?:\/\//i.test(text)) {
    errors.push('overlay.html must not contain external http:// or https:// URLs.');
  }
  if (/@import\s+(?:url\s*\(|["'])/i.test(text)) {
    errors.push('overlay.html must not use CSS @import (external fonts/stylesheets are forbidden).');
  }
  if (/<link\b[^>]*href\s*=/i.test(text)) {
    errors.push('overlay.html must not contain external <link href="..."> tags.');
  }
  if (/fonts\.googleapis\.com|fonts\.gstatic\.com|use\.typekit\.net/i.test(text)) {
    errors.push('overlay.html must not reference remote webfont hosts.');
  }
  if (/\brequestAnimationFrame\s*\(/.test(text)) {
    errors.push('overlay.html must be deterministic on the paused clock without requestAnimationFrame loops.');
  }
  return errors;
}

export function buildOverlayRenderContext({
  timeSec = 0,
  localTimeSec = undefined,
  cues = [],
  width = 1920,
  height = 1080,
  aspect = '16:9',
  preset = null,
  theme = 'dark',
  fps = 30,
  previewFallback = false,
} = {}) {
  const t = Number(timeSec) || 0;
  const normalizedCues = Array.isArray(cues) ? cues : [];
  const activeCues = normalizedCues.filter((cue) => t >= Number(cue.startSec) && t < Number(cue.endSec));
  const words = [];
  for (const cue of activeCues) {
    if (Array.isArray(cue.words) && cue.words.length > 0) {
      words.push(...cue.words);
    } else {
      const tokens = String(cue.text || '').trim().split(/\s+/).filter(Boolean);
      const dur = Math.max(0.05, Number(cue.endSec) - Number(cue.startSec));
      const slice = dur / Math.max(1, tokens.length);
      tokens.forEach((word, idx) => {
        words.push({
          word,
          startSec: Number((Number(cue.startSec) + idx * slice).toFixed(4)),
          endSec: Number((Number(cue.startSec) + (idx + 1) * slice).toFixed(4)),
        });
      });
    }
  }
  const safeArea = getSafeAreaForFormat(aspect, width, height, preset);
  return {
    timeSec: t,
    localTimeSec: localTimeSec !== undefined ? Number(localTimeSec) : t,
    cues: normalizedCues,
    activeCues,
    words,
    width,
    height,
    safeArea,
    aspect,
    theme,
    fps,
    previewFallback,
  };
}

/**
 * Captures an HTML overlay deterministically with transparent alpha (`omitBackground: true`),
 * driving `window.render(t, params, ctx)` on the paused clock and aborting any non-local network request.
 */
export async function captureHtmlOverlayFrames({
  overlayUrl,
  width = 960,
  height = 540,
  fps = 24,
  startSec = 0,
  durationSec = 1,
  clipStartSec = 0,
  theme = 'dark',
  aspect = '16:9',
  preset = null,
  params = {},
  cues = [],
  onFrame,
  signal,
  log = () => {},
}) {
  throwIfAborted(signal);
  const browserInfo = await discoverBrowser();
  const totalFrames = Math.max(1, Math.round(durationSec * fps));
  log(`[overlay-capture] launching ${browserInfo.channel} (${width}x${height} @ ${fps}fps, ${totalFrames} alpha frames)`);

  const browser = await launchDeterministicBrowser(browserInfo);
  const onAbort = () => browser.close().catch(() => {});
  if (signal) signal.addEventListener('abort', onAbort, { once: true });

  let context;
  try {
    context = await browser.newContext({
      viewport: { width, height },
      deviceScaleFactor: 1,
      colorScheme: theme === 'light' ? 'light' : 'dark',
    });
    const page = await context.newPage();

    const blockedRequests = [];
    await page.route('**/*', (route) => {
      const url = route.request().url();
      if (isAllowedLocalOverlayUrl(url)) {
        return route.continue();
      }
      blockedRequests.push(url);
      return route.abort('blockedbyclient');
    });

    const pageErrors = [];
    page.on('pageerror', (err) => {
      pageErrors.push(err?.stack || err?.message || String(err));
    });

    await page.clock.install({ time: Math.round(startSec * 1000) });
    await page.goto(overlayUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    await page.evaluate(async () => {
      if (document.fonts && document.fonts.ready) {
        await document.fonts.ready;
      }
    });

    if (blockedRequests.length > 0) {
      throw new Error(`Overlay attempted forbidden external network request(s): ${blockedRequests.join(', ')}`);
    }
    if (pageErrors.length > 0) {
      throw new Error(`Overlay threw an uncaught error on load: ${pageErrors[0]}`);
    }

    const hasRender = await page.evaluate(() => typeof window.render === 'function');
    if (!hasRender) {
      throw new Error(`Overlay at ${overlayUrl} must expose window.render(t, params, ctx)`);
    }

    for (let frameIdx = 0; frameIdx < totalFrames; frameIdx++) {
      throwIfAborted(signal);
      const tGlobal = startSec + frameIdx / fps;
      const tLocal = Math.max(0, tGlobal - clipStartSec);
      await page.clock.setFixedTime(Math.round(tGlobal * 1000));

      const ctx = buildOverlayRenderContext({
        timeSec: tGlobal,
        localTimeSec: tLocal,
        cues,
        width,
        height,
        aspect,
        preset,
        theme,
        fps,
        previewFallback: false,
      });

      await page.evaluate(
        async ({ t, p, renderCtx }) => {
          await window.render(t, p, renderCtx);
        },
        { t: tGlobal, p: params, renderCtx: ctx },
      );

      if (blockedRequests.length > 0) {
        throw new Error(`Overlay attempted forbidden external network request(s): ${blockedRequests.join(', ')}`);
      }
      if (pageErrors.length > 0) {
        throw new Error(`Overlay threw error at frame ${frameIdx} (t=${tGlobal.toFixed(3)}s): ${pageErrors[0]}`);
      }

      const pngBuffer = await page.screenshot({ type: 'png', omitBackground: true });
      throwIfAborted(signal);
      if (onFrame) {
        await onFrame(frameIdx, pngBuffer, totalFrames);
      }
    }

    log(`[overlay-capture] completed ${totalFrames} deterministic alpha frames`);
    return { totalFrames, width, height, fps };
  } finally {
    if (signal) signal.removeEventListener('abort', onAbort);
    if (context) await context.close().catch(() => {});
    activeBrowsers.delete(browser);
    await browser.close().catch(() => {});
  }
}

const VALIDATION_FORMATS = [
  { id: '16:9', aspect: '16:9', preset: null, width: 640, height: 360 },
  { id: '9:16', aspect: '9:16', preset: null, width: 360, height: 640 },
  { id: '4:5', aspect: '4:5', preset: null, width: 400, height: 500 },
  { id: '1:1', aspect: '1:1', preset: null, width: 400, height: 400 },
  { id: 'Threads', aspect: '9:16', preset: 'threads_9x16', width: 360, height: 640 },
];

/**
 * Validates an HTML overlay sequentially in a single headless Chromium browser:
 *  - Static check for zero external URLs / fonts / rAF loops
 *  - Zero external network requests enforced via page.route
 *  - Deterministic two-render equality check at identical timestamp `t`
 *  - Rendered text bounding boxes fit strictly inside safe areas for 16:9, 9:16, 4:5, 1:1, and Threads
 */
export async function validateOverlayInPlaywright({
  overlayHtmlPath = null,
  overlayUrl,
  params = {},
  cues = [],
  formats = null,
  signal,
} = {}) {
  throwIfAborted(signal);
  const errors = [];
  let noExternalUrls = true;
  let deterministic = false;
  let zeroNetwork = true;
  const safeAreas = {};

  if (overlayHtmlPath) {
    const htmlText = await fsp.readFile(overlayHtmlPath, 'utf8');
    const staticErrs = checkOverlayHtmlStatic(htmlText);
    if (staticErrs.length > 0) {
      noExternalUrls = false;
      errors.push(...staticErrs);
    }
  }

  const browserInfo = await discoverBrowser();
  const browser = await launchDeterministicBrowser(browserInfo);
  const onAbort = () => browser.close().catch(() => {});
  if (signal) signal.addEventListener('abort', onAbort, { once: true });

  const targetFormats = Array.isArray(formats) && formats.length > 0
    ? VALIDATION_FORMATS.filter((f) => formats.includes(f.id) || formats.includes(f.aspect))
    : VALIDATION_FORMATS;

  let context;
  try {
    context = await browser.newContext({
      viewport: { width: 640, height: 360 },
      deviceScaleFactor: 1,
      colorScheme: 'dark',
    });
    const page = await context.newPage();

    const blockedRequests = [];
    await page.route('**/*', (route) => {
      const url = route.request().url();
      if (isAllowedLocalOverlayUrl(url)) {
        return route.continue();
      }
      blockedRequests.push(url);
      return route.abort('blockedbyclient');
    });

    const pageErrors = [];
    page.on('pageerror', (err) => {
      pageErrors.push(err?.message || String(err));
    });

    await page.clock.install({ time: 1000 });
    await page.goto(overlayUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    await page.evaluate(async () => {
      if (document.fonts && document.fonts.ready) {
        await document.fonts.ready;
      }
    });

    const hasRender = await page.evaluate(() => typeof window.render === 'function');
    if (!hasRender) {
      errors.push('overlay.html does not expose window.render(t, params, ctx).');
      return {
        valid: false,
        errors,
        checks: { noExternalUrls, deterministic: false, zeroNetwork: blockedRequests.length === 0, safeAreas },
      };
    }

    const effectiveCues =
      Array.isArray(cues) && cues.length > 0
        ? cues
        : [{ id: 'val_cue_1', startSec: 0, endSec: 5, text: 'Deterministic overlay safe area check' }];

    // 1. Deterministic two-render equality check at t = 1.0s
    const detCtx1 = buildOverlayRenderContext({
      timeSec: 1.0,
      localTimeSec: 1.0,
      cues: effectiveCues,
      width: 640,
      height: 360,
      aspect: '16:9',
      fps: 24,
      previewFallback: true,
    });
    const detCtxMid = buildOverlayRenderContext({
      timeSec: 2.25,
      localTimeSec: 2.25,
      cues: effectiveCues,
      width: 640,
      height: 360,
      aspect: '16:9',
      fps: 24,
      previewFallback: true,
    });
    await page.clock.setFixedTime(1000);
    await page.evaluate(({ t, p, ctx }) => window.render(t, p, ctx), { t: 1.0, p: params, ctx: detCtx1 });
    const shotA = await page.screenshot({ type: 'png', omitBackground: true });

    await page.clock.setFixedTime(2250);
    await page.evaluate(({ t, p, ctx }) => window.render(t, p, ctx), { t: 2.25, p: params, ctx: detCtxMid });

    await page.clock.setFixedTime(1000);
    await page.evaluate(({ t, p, ctx }) => window.render(t, p, ctx), { t: 1.0, p: params, ctx: detCtx1 });
    const shotB = await page.screenshot({ type: 'png', omitBackground: true });

    deterministic = Buffer.compare(shotA, shotB) === 0;
    if (!deterministic) {
      errors.push('Overlay failed deterministic two-render equality check at t=1.0s.');
    }

    // 2. Safe-area bounding box verification across 16:9, 9:16, 4:5, 1:1, Threads
    for (const fmt of targetFormats) {
      throwIfAborted(signal);
      await page.setViewportSize({ width: fmt.width, height: fmt.height });
      const fmtCtx = buildOverlayRenderContext({
        timeSec: 1.0,
        localTimeSec: 1.0,
        cues: effectiveCues,
        width: fmt.width,
        height: fmt.height,
        aspect: fmt.aspect,
        preset: fmt.preset,
        fps: 24,
        previewFallback: true,
      });
      await page.clock.setFixedTime(1000);
      await page.evaluate(({ t, p, ctx }) => window.render(t, p, ctx), { t: 1.0, p: params, ctx: fmtCtx });

      const boxes = await page.evaluate(() => {
        const targets = Array.from(document.querySelectorAll('[data-overlay-text="true"]'));
        const els =
          targets.length > 0
            ? targets
            : Array.from(document.body.querySelectorAll('*')).filter((el) => {
                const style = window.getComputedStyle(el);
                if (style.display === 'none' || style.visibility === 'hidden') return false;
                const txt = (el.textContent || '').trim();
                return txt.length > 0 && el.children.length === 0;
              });
        return els
          .map((el) => {
            const style = window.getComputedStyle(el);
            if (style.display === 'none' || style.visibility === 'hidden') return null;
            const r = el.getBoundingClientRect();
            if (r.width <= 0 || r.height <= 0) return null;
            return {
              left: Number(r.left.toFixed(2)),
              top: Number(r.top.toFixed(2)),
              right: Number(r.right.toFixed(2)),
              bottom: Number(r.bottom.toFixed(2)),
              width: Number(r.width.toFixed(2)),
              height: Number(r.height.toFixed(2)),
            };
          })
          .filter(Boolean);
      });

      const safe = fmtCtx.safeArea;
      const maxX = fmt.width - safe.right;
      const maxY = fmt.height - safe.bottom;
      const tol = 1.5;
      const fmtErrors = [];

      for (const b of boxes) {
        if (b.left < safe.left - tol || b.right > maxX + tol || b.top < safe.top - tol || b.bottom > maxY + tol) {
          fmtErrors.push(
            `Overlay bounding box (${b.left},${b.top}..${b.right},${b.bottom}) overflows ${fmt.id} safe area (${safe.left},${safe.top}..${maxX},${maxY}).`,
          );
        }
      }

      safeAreas[fmt.id] = {
        ok: fmtErrors.length === 0,
        width: fmt.width,
        height: fmt.height,
        safeArea: safe,
        boxes,
        errors: fmtErrors,
      };
      if (fmtErrors.length > 0) {
        errors.push(...fmtErrors);
      }
    }

    if (blockedRequests.length > 0) {
      zeroNetwork = false;
      errors.push(`Overlay attempted external network request(s): ${blockedRequests.join(', ')}`);
    }
    if (pageErrors.length > 0) {
      errors.push(`Overlay runtime error(s): ${pageErrors.join('; ')}`);
    }

    return {
      valid: errors.length === 0,
      errors,
      checks: {
        noExternalUrls,
        deterministic,
        zeroNetwork,
        safeAreas,
      },
    };
  } finally {
    if (signal) signal.removeEventListener('abort', onAbort);
    if (context) await context.close().catch(() => {});
    activeBrowsers.delete(browser);
    await browser.close().catch(() => {});
  }
}

// ============================================================================
// Visual Inspection: 480px Vertical Contact Sheet & Live Editor Snapshot
// (Single Chromium browser torn down cleanly in finally after every call)
// ============================================================================

function escapeHtmlText(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function readPngDimensions(buf) {
  if (!buf || buf.length < 24 || buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4e || buf[3] !== 0x47) {
    return { width: 0, height: 0 };
  }
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
  };
}

/**
 * Renders a phone-readable 480px-wide vertical contact sheet PNG grouped by `act` or `lane`.
 * Launches a single Playwright browser and tears down page/context/browser in `finally`.
 */
export async function renderContactSheetPng({
  title = 'Contact Sheet',
  projectSlug = '',
  per = 'lane',
  groups = [],
  width = 480,
  signal,
} = {}) {
  throwIfAborted(signal);
  const sheetWidth = Math.max(320, Math.min(1920, Math.round(Number(width) || 480)));
  const browserInfo = await discoverBrowser();
  const browser = await launchDeterministicBrowser(browserInfo);
  const onAbort = () => browser.close().catch(() => {});
  if (signal) signal.addEventListener('abort', onAbort, { once: true });

  const statusColor = (st) => {
    const s = String(st || '').toLowerCase();
    if (s === 'done' || s === 'selected' || s === 'ready' || s === 'keys_ok') return '#10b981';
    if (s === 'hold' || s === 'rejected' || s === 'failed') return '#ef4444';
    if (s === 'in_review' || s === 'take_qa' || s === 'provisional') return '#f59e0b';
    return '#64748b';
  };

  const groupsHtml =
    groups.length > 0
      ? groups
          .map((g) => {
            const tilesHtml = (g.tiles || [])
              .map((tile) => {
                const badgeBg = statusColor(tile.status);
                const mediaHtml = tile.imageDataUrl
                  ? `<img src="${tile.imageDataUrl}" alt="${escapeHtmlText(tile.id)}" />`
                  : `<div class="slate">
                      <div class="slate-id">${escapeHtmlText(tile.id)}</div>
                      <div class="slate-sub">${escapeHtmlText(tile.label || tile.sourceKind || 'slate')}</div>
                    </div>`;
                return `<div class="tile">
                  <div class="thumb">${mediaHtml}<span class="src-tag">${escapeHtmlText(tile.sourceKind || 'slate')}</span></div>
                  <div class="meta">
                    <div class="meta-top">
                      <span class="tile-id">${escapeHtmlText(tile.id)}</span>
                      <span class="status" style="background:${badgeBg}">${escapeHtmlText(tile.status || 'clip')}</span>
                    </div>
                    <div class="time">${escapeHtmlText(tile.timeRange || '')}</div>
                  </div>
                </div>`;
              })
              .join('\n');
            return `<section class="group">
              <div class="group-hdr">${escapeHtmlText(g.name)} <span>(${(g.tiles || []).length})</span></div>
              <div class="grid">${tilesHtml}</div>
            </section>`;
          })
          .join('\n')
      : `<div class="empty">No clips or shot slots in project.</div>`;

  const html = `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    html, body {
      width: ${sheetWidth}px;
      background: #0b0f17;
      color: #f8fafc;
      font-family: Inter, system-ui, -apple-system, sans-serif;
      font-size: 12px;
      line-height: 1.35;
    }
    .sheet { width: ${sheetWidth}px; padding: 12px; }
    .hdr {
      display: flex;
      justify-content: space-between;
      align-items: baseline;
      border-bottom: 1px solid #1e293b;
      padding-bottom: 8px;
      margin-bottom: 10px;
    }
    .hdr h1 { font-size: 14px; font-weight: 700; color: #f8fafc; }
    .hdr .sub { font-size: 10px; color: #94a3b8; }
    .group { margin-bottom: 12px; }
    .group-hdr {
      font-size: 11px;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      color: #38bdf8;
      margin-bottom: 6px;
    }
    .group-hdr span { color: #64748b; font-weight: 500; }
    .grid {
      display: grid;
      grid-template-columns: repeat(2, 1fr);
      gap: 8px;
    }
    .tile {
      background: #111827;
      border: 1px solid #1f2937;
      border-radius: 6px;
      overflow: hidden;
    }
    .thumb {
      position: relative;
      width: 100%;
      aspect-ratio: 16 / 9;
      background: #0f172a;
      display: flex;
      align-items: center;
      justify-content: center;
      overflow: hidden;
    }
    .thumb img { width: 100%; height: 100%; object-fit: cover; display: block; }
    .slate { text-align: center; padding: 6px; }
    .slate-id { font-size: 11px; font-weight: 700; color: #e2e8f0; }
    .slate-sub { font-size: 9px; color: #94a3b8; margin-top: 2px; }
    .src-tag {
      position: absolute;
      top: 4px;
      right: 4px;
      font-size: 8px;
      text-transform: uppercase;
      padding: 1px 4px;
      border-radius: 3px;
      background: rgba(15, 23, 42, 0.82);
      color: #cbd5e1;
    }
    .meta { padding: 6px; }
    .meta-top { display: flex; justify-content: space-between; align-items: center; gap: 4px; }
    .tile-id {
      font-size: 10px;
      font-weight: 700;
      color: #f1f5f9;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .status {
      font-size: 8px;
      font-weight: 700;
      text-transform: uppercase;
      color: #ffffff;
      padding: 1px 5px;
      border-radius: 999px;
      flex-shrink: 0;
    }
    .time { font-size: 9px; color: #94a3b8; margin-top: 2px; font-variant-numeric: tabular-nums; }
    .empty { padding: 24px 12px; text-align: center; color: #94a3b8; }
  </style>
</head>
<body>
  <div class="sheet">
    <header class="hdr">
      <h1>${escapeHtmlText(title || projectSlug || 'Contact Sheet')}</h1>
      <span class="sub">${escapeHtmlText(projectSlug)} · by ${escapeHtmlText(per)} · ${sheetWidth}px</span>
    </header>
    ${groupsHtml}
  </div>
</body>
</html>`;

  let context;
  let page;
  try {
    context = await browser.newContext({
      viewport: { width: sheetWidth, height: 640 },
      deviceScaleFactor: 1,
      colorScheme: 'dark',
    });
    page = await context.newPage();
    await page.route('**/*', (route) => {
      const url = route.request().url();
      if (isAllowedLocalOverlayUrl(url)) return route.continue();
      return route.abort('blockedbyclient');
    });
    await page.setContent(html, { waitUntil: 'load', timeout: 20_000 });
    const pngBuffer = await page.screenshot({ type: 'png', fullPage: true });
    const dims = readPngDimensions(pngBuffer);
    return {
      pngBuffer,
      width: dims.width || sheetWidth,
      height: dims.height || 640,
    };
  } finally {
    if (signal) signal.removeEventListener('abort', onAbort);
    if (page) await page.close().catch(() => {});
    if (context) await context.close().catch(() => {});
    activeBrowsers.delete(browser);
    await browser.close().catch(() => {});
  }
}

/**
 * Captures ONE PNG snapshot of the live editor UI (?project=<slug>&theme=...)
 * via a single Playwright browser and tears down page/context/browser in `finally`.
 */
export async function captureEditorSnapshotPng({
  url,
  width = 1440,
  height = 900,
  theme = 'dark',
  signal,
} = {}) {
  throwIfAborted(signal);
  const vpW = Math.max(320, Math.min(3840, Math.round(Number(width) || 1440)));
  const vpH = Math.max(240, Math.min(2160, Math.round(Number(height) || 900)));
  const browserInfo = await discoverBrowser();
  const browser = await launchDeterministicBrowser(browserInfo);
  const onAbort = () => browser.close().catch(() => {});
  if (signal) signal.addEventListener('abort', onAbort, { once: true });

  let context;
  let page;
  try {
    context = await browser.newContext({
      viewport: { width: vpW, height: vpH },
      deviceScaleFactor: 1,
      colorScheme: theme === 'light' ? 'light' : 'dark',
    });
    page = await context.newPage();
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    await page.evaluate(async () => {
      if (document.fonts && document.fonts.ready) {
        await document.fonts.ready;
      }
    });
    const pngBuffer = await page.screenshot({ type: 'png' });
    const dims = readPngDimensions(pngBuffer);
    return {
      pngBuffer,
      width: dims.width || vpW,
      height: dims.height || vpH,
    };
  } finally {
    if (signal) signal.removeEventListener('abort', onAbort);
    if (page) await page.close().catch(() => {});
    if (context) await context.close().catch(() => {});
    activeBrowsers.delete(browser);
    await browser.close().catch(() => {});
  }
}
