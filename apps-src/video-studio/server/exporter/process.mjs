import { spawn } from 'node:child_process';
import { killChildProcess, registerChildProcess } from '../media.mjs';
import { captureHtmlOverlayFrames, captureHtmlSceneFrames } from '../capture.mjs';

export function runFfmpegWithProgress(args, { durationSec, signal, onProgress, onLog }) {
  return new Promise((resolve, reject) => {
    const child = registerChildProcess(
      spawn('ffmpeg', args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      }),
    );

    let settled = false;
    let stdoutBuf = '';
    let stderrBuf = '';
    let currentFrame = 0;
    let currentFps = 0;
    let currentOutTimeSec = 0;
    const startedAt = Date.now();

    const finish = (err) => {
      if (settled) return;
      settled = true;
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else resolve();
    };

    const onAbort = () => {
      killChildProcess(child);
      const err = new Error('Export cancelled');
      err.name = 'AbortError';
      finish(err);
    };

    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk.toString('utf8');
      const lines = stdoutBuf.split(/\r?\n/);
      stdoutBuf = lines.pop() || '';
      for (const line of lines) {
        const eq = line.indexOf('=');
        if (eq < 0) continue;
        const key = line.slice(0, eq).trim();
        const val = line.slice(eq + 1).trim();
        if (key === 'frame') {
          const n = Number(val);
          if (Number.isFinite(n) && n >= 0) currentFrame = Math.floor(n);
        } else if (key === 'fps') {
          const n = Number(val);
          if (Number.isFinite(n) && n >= 0) currentFps = n;
        } else if (key === 'out_time_us' || key === 'out_time_ms') {
          const n = Number(val);
          if (Number.isFinite(n) && n >= 0) {
            currentOutTimeSec = n / 1_000_000;
          }
        } else if (key === 'progress') {
          const ratio = durationSec > 0 ? Math.max(0, Math.min(1, currentOutTimeSec / durationSec)) : 0;
          const elapsedSec = (Date.now() - startedAt) / 1000;
          const etaSeconds =
            ratio > 0.02 && ratio < 1
              ? Number(((elapsedSec * (1 - ratio)) / ratio).toFixed(1))
              : val === 'end'
                ? 0
                : null;
          onProgress?.({
            ratio: val === 'end' ? 1 : ratio,
            frame: currentFrame,
            fps: currentFps,
            etaSeconds,
          });
        }
      }
    });

    child.stderr.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      stderrBuf += text;
      const lines = text.split(/\r?\n/);
      for (const l of lines) {
        const trimmed = l.trim();
        if (trimmed) onLog?.(trimmed);
      }
    });

    child.once('error', (err) => finish(err));
    child.once('close', (code) => {
      if (signal?.aborted) {
        const err = new Error('Export cancelled');
        err.name = 'AbortError';
        finish(err);
        return;
      }
      if (code === 0) {
        finish(null);
      } else {
        const tail = stderrBuf.trim().split(/\r?\n/).slice(-8).join('\n');
        finish(new Error(`ffmpeg exited with code ${code}: ${tail}`));
      }
    });
  });
}

// Pipe PNG frames from deterministic Playwright capture directly into FFmpeg stdin
export async function captureSceneToIntermediateVideo({
  sceneUrl,
  outVideoPath,
  width,
  height,
  fps,
  startSec,
  durationSec,
  theme,
  props,
  signal,
  onProgress,
  onLog,
}) {
  const args = [
    '-y',
    '-v',
    'error',
    '-threads',
    '2',
    '-f',
    'image2pipe',
    '-vcodec',
    'png',
    '-framerate',
    String(fps),
    '-i',
    'pipe:0',
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-crf',
    '10',
    '-pix_fmt',
    'yuv420p',
    outVideoPath,
  ];

  const child = registerChildProcess(
    spawn('ffmpeg', args, {
      stdio: ['pipe', 'ignore', 'pipe'],
      windowsHide: true,
    }),
  );

  let stderrText = '';
  child.stderr.on('data', (d) => {
    stderrText += d.toString('utf8');
  });

  // H7: Prevent unhandled EPIPE / stream errors on child.stdin
  let stdinError = null;
  child.stdin.on('error', (err) => {
    stdinError = err;
  });

  const ffmpegExitPromise = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`Scene intermediate ffmpeg exited with code ${code}: ${stderrText.trim()}`));
    });
  });

  const waitForStdinDrain = () =>
    new Promise((resolve, reject) => {
      if (stdinError) return reject(stdinError);
      if (child.exitCode !== null || child.stdin.destroyed || child.stdin.writableEnded) {
        return reject(new Error(`Scene intermediate ffmpeg closed stdin early: ${stderrText.trim()}`));
      }
      if (signal?.aborted) {
        const abortErr = new Error('Capture aborted');
        abortErr.name = 'AbortError';
        return reject(abortErr);
      }
      const cleanup = () => {
        child.stdin.removeListener('drain', onDrain);
        child.stdin.removeListener('close', onPrematureClose);
        child.stdin.removeListener('error', onErr);
        child.removeListener('close', onPrematureClose);
        child.removeListener('error', onErr);
        if (signal) signal.removeEventListener('abort', onSigAbort);
      };
      const onDrain = () => {
        cleanup();
        resolve();
      };
      const onErr = (err) => {
        cleanup();
        reject(err);
      };
      const onPrematureClose = () => {
        cleanup();
        reject(new Error(`Scene intermediate ffmpeg terminated before drain: ${stderrText.trim()}`));
      };
      const onSigAbort = () => {
        cleanup();
        const abortErr = new Error('Capture aborted');
        abortErr.name = 'AbortError';
        reject(abortErr);
      };
      child.stdin.once('drain', onDrain);
      child.stdin.once('close', onPrematureClose);
      child.stdin.once('error', onErr);
      child.once('close', onPrematureClose);
      child.once('error', onErr);
      if (signal) signal.addEventListener('abort', onSigAbort, { once: true });
    });

  const onAbort = () => killChildProcess(child);
  if (signal) signal.addEventListener('abort', onAbort, { once: true });

  try {
    await captureHtmlSceneFrames({
      sceneUrl,
      width,
      height,
      fps,
      startSec,
      durationSec,
      theme,
      props,
      signal,
      log: onLog,
      onFrame: async (frameIdx, pngBuffer, totalFrames) => {
        if (stdinError) {
          throw stdinError;
        }
        if (child.exitCode !== null || child.stdin.destroyed) {
          throw new Error(`Scene intermediate ffmpeg terminated early: ${stderrText.trim()}`);
        }
        const canContinue = child.stdin.write(pngBuffer);
        if (!canContinue) {
          await waitForStdinDrain();
        }
        onProgress?.(frameIdx + 1, totalFrames);
      },
    });
    if (!child.stdin.destroyed) child.stdin.end();
    await ffmpegExitPromise;
  } catch (err) {
    try {
      child.stdin.destroy();
    } catch {
      // ignore
    }
    killChildProcess(child);
    await ffmpegExitPromise.catch(() => {});
    throw err;
  } finally {
    if (signal) signal.removeEventListener('abort', onAbort);
  }
}

// Pipe transparent RGBA PNG frames from deterministic Playwright overlay capture into FFmpeg
export async function captureOverlayToIntermediateRgba({
  overlayUrl,
  outVideoPath,
  width,
  height,
  fps,
  startSec,
  durationSec,
  clipStartSec,
  theme,
  aspect,
  preset,
  params,
  cues,
  signal,
  onProgress,
  onLog,
}) {
  const args = [
    '-y',
    '-v',
    'error',
    '-threads',
    '2',
    '-f',
    'image2pipe',
    '-vcodec',
    'png',
    '-framerate',
    String(fps),
    '-i',
    'pipe:0',
    '-c:v',
    'png',
    '-pix_fmt',
    'rgba',
    outVideoPath,
  ];

  const child = registerChildProcess(
    spawn('ffmpeg', args, {
      stdio: ['pipe', 'ignore', 'pipe'],
      windowsHide: true,
    }),
  );

  let stderrText = '';
  child.stderr.on('data', (d) => {
    stderrText += d.toString('utf8');
  });

  let stdinError = null;
  child.stdin.on('error', (err) => {
    stdinError = err;
  });

  const ffmpegExitPromise = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`Overlay intermediate ffmpeg exited with code ${code}: ${stderrText.trim()}`));
    });
  });

  const waitForStdinDrain = () =>
    new Promise((resolve, reject) => {
      if (stdinError) return reject(stdinError);
      if (child.exitCode !== null || child.stdin.destroyed || child.stdin.writableEnded) {
        return reject(new Error(`Overlay intermediate ffmpeg closed stdin early: ${stderrText.trim()}`));
      }
      if (signal?.aborted) {
        const abortErr = new Error('Capture aborted');
        abortErr.name = 'AbortError';
        return reject(abortErr);
      }
      const cleanup = () => {
        child.stdin.removeListener('drain', onDrain);
        child.stdin.removeListener('close', onPrematureClose);
        child.stdin.removeListener('error', onErr);
        child.removeListener('close', onPrematureClose);
        child.removeListener('error', onErr);
        if (signal) signal.removeEventListener('abort', onSigAbort);
      };
      const onDrain = () => {
        cleanup();
        resolve();
      };
      const onErr = (err) => {
        cleanup();
        reject(err);
      };
      const onPrematureClose = () => {
        cleanup();
        reject(new Error(`Overlay intermediate ffmpeg terminated before drain: ${stderrText.trim()}`));
      };
      const onSigAbort = () => {
        cleanup();
        const abortErr = new Error('Capture aborted');
        abortErr.name = 'AbortError';
        reject(abortErr);
      };
      child.stdin.once('drain', onDrain);
      child.stdin.once('close', onPrematureClose);
      child.stdin.once('error', onErr);
      child.once('close', onPrematureClose);
      child.once('error', onErr);
      if (signal) signal.addEventListener('abort', onSigAbort, { once: true });
    });

  const onAbort = () => killChildProcess(child);
  if (signal) signal.addEventListener('abort', onAbort, { once: true });

  try {
    await captureHtmlOverlayFrames({
      overlayUrl,
      width,
      height,
      fps,
      startSec,
      durationSec,
      clipStartSec,
      theme,
      aspect,
      preset,
      params,
      cues,
      signal,
      log: onLog,
      onFrame: async (frameIdx, pngBuffer, totalFrames) => {
        if (stdinError) throw stdinError;
        if (child.exitCode !== null || child.stdin.destroyed) {
          throw new Error(`Overlay intermediate ffmpeg terminated early: ${stderrText.trim()}`);
        }
        const canContinue = child.stdin.write(pngBuffer);
        if (!canContinue) {
          await waitForStdinDrain();
        }
        onProgress?.(frameIdx + 1, totalFrames);
      },
    });
    if (!child.stdin.destroyed) child.stdin.end();
    await ffmpegExitPromise;
  } catch (err) {
    try {
      child.stdin.destroy();
    } catch {
      // ignore
    }
    killChildProcess(child);
    await ffmpegExitPromise.catch(() => {});
    throw err;
  } finally {
    if (signal) signal.removeEventListener('abort', onAbort);
  }
}
