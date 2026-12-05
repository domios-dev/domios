export function createVisualCapture({ throwIfAborted, discoverBrowser, launchDeterministicBrowser, isAllowedLocalOverlayUrl, activeBrowsers }) {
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
async function renderContactSheetPng({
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
async function captureEditorSnapshotPng({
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

  return { renderContactSheetPng, captureEditorSnapshotPng };
}
