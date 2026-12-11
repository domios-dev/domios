import crypto from 'node:crypto';
import path from 'node:path';
import type { StudioConfig } from '../src/shared/contract';
import { atomicWriteFile } from './store';
import { resolveBrowser } from './tools';

export class BrowserUnavailableError extends Error {
  readonly status = 503 as const;
  readonly code = 'browser_unavailable' as const;
  constructor(message = 'No Chromium-based browser is available for snapshots; install Chrome, Edge, or Chromium, or set browserPath in aus.config.json.') {
    super(message);
  }
}

export interface SnapshotOptions {
  config: StudioConfig;
  targetUrl: string;
  width?: number;
  height?: number;
  theme?: 'light' | 'dark' | 'emerald';
  outPath?: string;
}

export interface SnapshotOutput {
  png: Uint8Array;
  width: number;
  height: number;
  sha256: string;
  path?: string;
}

export async function captureUiSnapshot(opts: SnapshotOptions): Promise<SnapshotOutput> {
  const browserPath = await resolveBrowser(opts.config);
  if (!browserPath) {
    throw new BrowserUnavailableError();
  }

  let chromium: typeof import('playwright-core')['chromium'];
  try {
    const pw = await import('playwright-core');
    chromium = pw.chromium;
  } catch {
    throw new BrowserUnavailableError(
      'playwright-core is not available in this runtime; cannot capture UI snapshot.',
    );
  }

  const width = Math.max(320, Math.min(3840, Math.round(opts.width ?? 1280)));
  const height = Math.max(240, Math.min(2160, Math.round(opts.height ?? 800)));

  const browser = await chromium.launch({
    executablePath: browserPath,
    headless: true,
    args: ['--no-sandbox', '--disable-gpu'],
  });
  try {
    const context = await browser.newContext({
      viewport: { width, height },
      colorScheme: opts.theme === 'light' ? 'light' : 'dark',
    });
    const page = await context.newPage();
    await page.goto(opts.targetUrl, { waitUntil: 'networkidle', timeout: 20_000 });
    await page.evaluate(async () => {
      if (document.fonts && document.fonts.ready) {
        await document.fonts.ready;
      }
    });
    const pngBuffer = await page.screenshot({ type: 'png', fullPage: false });
    await context.close();
    const png = new Uint8Array(pngBuffer);
    const sha256 = crypto.createHash('sha256').update(png).digest('hex');

    let savedPath: string | undefined;
    if (opts.outPath) {
      savedPath = path.resolve(opts.outPath);
      await atomicWriteFile(savedPath, png);
    }

    return { png, width, height, sha256, path: savedPath };
  } finally {
    await browser.close();
  }
}
