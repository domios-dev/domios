import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type { ExportCapabilities, StudioConfig } from '../src/shared/contract';

const execFileAsync = promisify(execFile);

const encoderProbes = new Map<string, Promise<ReadonlySet<string>>>();

/** Audio encoders compiled into this ffmpeg build, probed once per binary path. */
export function ffmpegAudioEncoders(ffmpegPath: string): Promise<ReadonlySet<string>> {
  let probe = encoderProbes.get(ffmpegPath);
  if (!probe) {
    probe = execFileAsync(ffmpegPath, ['-hide_banner', '-encoders'], { windowsHide: true, timeout: 15_000, maxBuffer: 4 * 1024 * 1024 })
      .then(({ stdout }) => new Set([...stdout.matchAll(/^\s*A\S*\s+(\S+)/gm)].map((match) => match[1])));
    encoderProbes.set(ffmpegPath, probe);
    probe.catch(() => encoderProbes.delete(ffmpegPath));
  }
  return probe;
}

export async function exportCapabilities(config: StudioConfig): Promise<ExportCapabilities> {
  const ffmpeg = await resolveFfmpeg(config);
  const encoders = ffmpeg ? await ffmpegAudioEncoders(ffmpeg).catch(() => new Set<string>()) : new Set<string>();
  return { wav: true, flac: encoders.has('flac'), mp3: encoders.has('libmp3lame'), stems: true, midi: true };
}

export async function runFfmpeg(ffmpegPath: string, args: string[]): Promise<void> {
  await execFileAsync(ffmpegPath, args, { windowsHide: true, timeout: 300_000, maxBuffer: 4 * 1024 * 1024 });
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    const stat = await fs.stat(filePath);
    return stat.isFile();
  } catch {
    return false;
  }
}

async function findOnPath(names: string[]): Promise<string | null> {
  const pathEnv = process.env.PATH || process.env.Path || '';
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  const exts =
    process.platform === 'win32'
      ? (process.env.PATHEXT || '.EXE;.CMD;.BAT').split(';').filter(Boolean)
      : [''];

  for (const dir of dirs) {
    for (const name of names) {
      const hasExt = path.extname(name).length > 0;
      const candidates = hasExt ? [name] : exts.map((ext) => `${name}${ext}`);
      for (const candidate of candidates) {
        const full = path.join(dir, candidate);
        if (await fileExists(full)) {
          return full;
        }
      }
    }
  }
  return null;
}

export async function resolveFfmpeg(config: StudioConfig): Promise<string | null> {
  if (config.ffmpegPath) {
    return (await fileExists(config.ffmpegPath)) ? config.ffmpegPath : null;
  }
  return findOnPath(process.platform === 'win32' ? ['ffmpeg.exe', 'ffmpeg'] : ['ffmpeg']);
}

export async function resolveBrowser(config: StudioConfig): Promise<string | null> {
  if (config.browserPath) {
    return (await fileExists(config.browserPath)) ? config.browserPath : null;
  }

  const envCandidates = [process.env.CHROME_PATH, process.env.CHROMIUM_PATH].filter(
    (v): v is string => Boolean(v && v.trim()),
  );
  for (const candidate of envCandidates) {
    if (await fileExists(candidate)) return candidate;
  }

  const fromPath = await findOnPath(
    process.platform === 'win32'
      ? ['chrome.exe', 'msedge.exe', 'chromium.exe']
      : ['chromium', 'chromium-browser', 'google-chrome', 'google-chrome-stable', 'microsoft-edge'],
  );
  if (fromPath) return fromPath;

  const platformCandidates: string[] = [];
  if (process.platform === 'win32') {
    const roots = [
      process.env.PROGRAMFILES,
      process.env['PROGRAMFILES(X86)'],
      process.env.LOCALAPPDATA,
    ].filter((v): v is string => Boolean(v));
    for (const root of roots) {
      platformCandidates.push(
        path.join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'),
        path.join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
        path.join(root, 'Chromium', 'Application', 'chrome.exe'),
      );
    }
  } else if (process.platform === 'darwin') {
    platformCandidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
    );
  } else {
    platformCandidates.push(
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/microsoft-edge',
    );
  }

  for (const candidate of platformCandidates) {
    if (await fileExists(candidate)) return candidate;
  }
  return null;
}

export async function convertToWavWithFfmpeg(
  ffmpegPath: string,
  inputPath: string,
  outputPath: string,
  sampleRate?: number,
): Promise<void> {
  const args = ['-y', '-i', inputPath, '-vn', '-acodec', 'pcm_s24le'];
  if (sampleRate && Number.isFinite(sampleRate)) {
    args.push('-ar', String(Math.round(sampleRate)));
  }
  args.push('-f', 'wav', outputPath);
  await execFileAsync(ffmpegPath, args, { windowsHide: true, timeout: 60_000 });
}
