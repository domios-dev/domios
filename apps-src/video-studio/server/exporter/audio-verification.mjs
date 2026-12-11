import { spawn } from 'node:child_process';
import { killChildProcess, registerChildProcess, runCommandCapture } from '../media.mjs';
import { NULL_SINK } from './constants.mjs';

function decodeMonoPcmFloat32(filePath, { sampleRate = 2000, maxDurationSec = 10, signal } = {}) {
  return new Promise((resolve, reject) => {
    const args = [
      '-v',
      'error',
      '-i',
      filePath,
      '-vn',
      '-t',
      String(maxDurationSec),
      '-ac',
      '1',
      '-ar',
      String(sampleRate),
      '-f',
      'f32le',
      'pipe:1',
    ];
    const child = registerChildProcess(
      spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }),
    );
    const chunks = [];
    let stderr = '';
    const onAbort = () => killChildProcess(child);
    if (signal) {
      if (signal.aborted) {
        onAbort();
        reject(new Error('Aborted'));
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    child.stdout.on('data', (c) => chunks.push(c));
    child.stderr.on('data', (c) => {
      stderr += c.toString('utf8');
    });
    child.once('error', (err) => {
      if (signal) signal.removeEventListener('abort', onAbort);
      reject(err);
    });
    child.once('close', (code) => {
      if (signal) signal.removeEventListener('abort', onAbort);
      if (code !== 0) {
        reject(new Error(`PCM decode failed (exit ${code}): ${stderr.trim()}`));
        return;
      }
      const buf = Buffer.concat(chunks);
      const count = Math.floor(buf.byteLength / 4);
      const samples = new Float32Array(count);
      for (let i = 0; i < count; i++) {
        samples[i] = buf.readFloatLE(i * 4);
      }
      resolve(samples);
    });
  });
}

function computeNormalizedCrossCorrelationLag(refArr, testArr, maxLag, step = 1) {
  const nRef = refArr.length;
  const nTest = testArr.length;
  if (nRef === 0 || nTest === 0) return { bestLag: 0, correlation: 0 };

  let meanRef = 0;
  for (let i = 0; i < nRef; i++) meanRef += refArr[i];
  meanRef /= nRef;

  let meanTest = 0;
  for (let i = 0; i < nTest; i++) meanTest += testArr[i];
  meanTest /= nTest;

  const refZ = new Float64Array(nRef);
  const testZ = new Float64Array(nTest);
  for (let i = 0; i < nRef; i++) refZ[i] = refArr[i] - meanRef;
  for (let i = 0; i < nTest; i++) testZ[i] = testArr[i] - meanTest;

  const evalLag = (lag) => {
    const startRef = Math.max(0, -lag);
    const endRef = Math.min(nRef, nTest - lag);
    const overlap = endRef - startRef;
    if (overlap < Math.min(nRef, nTest) * 0.25) return -Infinity;
    let num = 0;
    let denRef = 0;
    let denTest = 0;
    for (let i = startRef; i < endRef; i++) {
      const a = refZ[i];
      const b = testZ[i + lag];
      num += a * b;
      denRef += a * a;
      denTest += b * b;
    }
    const denom = Math.sqrt(denRef * denTest);
    if (denom < 1e-12) return 0;
    return num / denom;
  };

  let bestLag = 0;
  let bestCorr = -Infinity;
  const clampedMax = Math.min(maxLag, Math.floor(Math.min(nRef, nTest) * 0.6));
  for (let lag = -clampedMax; lag <= clampedMax; lag += step) {
    const c = evalLag(lag);
    if (c > bestCorr) {
      bestCorr = c;
      bestLag = lag;
    }
  }

  if (step > 1) {
    const refineStart = Math.max(-clampedMax, bestLag - step * 2);
    const refineEnd = Math.min(clampedMax, bestLag + step * 2);
    for (let lag = refineStart; lag <= refineEnd; lag++) {
      const c = evalLag(lag);
      if (c > bestCorr) {
        bestCorr = c;
        bestLag = lag;
      }
    }
  }

  return { bestLag, correlation: Number.isFinite(bestCorr) ? bestCorr : 0 };
}

/**
 * Deterministic audio cross-correlation drift check between an exported file
 * and a reference audio file. Positive signedDriftSec means `filePath` lags
 * behind `referenceAudioPath`.
 */
export async function computeAudioCrossCorrelationDrift(
  filePath,
  referenceAudioPath,
  { maxLagSec = 2.0, sampleRate = 2000, maxDurationSec = 10, signal } = {},
) {
  const [refSamples, testSamples] = await Promise.all([
    decodeMonoPcmFloat32(referenceAudioPath, { sampleRate, maxDurationSec, signal }),
    decodeMonoPcmFloat32(filePath, { sampleRate, maxDurationSec, signal }),
  ]);

  if (refSamples.length < 32 || testSamples.length < 32) {
    return { driftSec: 0, signedDriftSec: 0, correlation: 0, method: 'xcorr' };
  }

  // Compute 5ms-hop RMS energy envelope (200 Hz) so AAC phase shift cannot skew drift
  const hop = Math.max(1, Math.round(sampleRate * 0.005));
  const win = Math.max(hop, Math.round(sampleRate * 0.01));
  const buildEnvelope = (arr) => {
    const count = Math.max(1, Math.floor((arr.length - win) / hop) + 1);
    const env = new Float64Array(count);
    for (let i = 0; i < count; i++) {
      const offset = i * hop;
      let sumSq = 0;
      for (let j = 0; j < win && offset + j < arr.length; j++) {
        const s = arr[offset + j];
        sumSq += s * s;
      }
      env[i] = Math.sqrt(sumSq / win);
    }
    return env;
  };

  const refEnv = buildEnvelope(refSamples);
  const testEnv = buildEnvelope(testSamples);

  const stats = (arr) => {
    let sum = 0;
    for (let i = 0; i < arr.length; i++) sum += arr[i];
    const mean = sum / arr.length;
    let varSum = 0;
    for (let i = 0; i < arr.length; i++) {
      const d = arr[i] - mean;
      varSum += d * d;
    }
    return { mean, std: Math.sqrt(varSum / arr.length) };
  };

  const refEnvStats = stats(refEnv);
  const testEnvStats = stats(testEnv);
  const hasModulatedEnvelope =
    refEnvStats.mean > 1e-5 &&
    testEnvStats.mean > 1e-5 &&
    refEnvStats.std / refEnvStats.mean > 0.05 &&
    testEnvStats.std / testEnvStats.mean > 0.05;

  let signedDriftSec = 0;
  let correlation = 0;

  if (hasModulatedEnvelope) {
    const envRate = sampleRate / hop;
    const maxLagEnv = Math.max(1, Math.round(maxLagSec * envRate));
    const res = computeNormalizedCrossCorrelationLag(refEnv, testEnv, maxLagEnv, 1);
    signedDriftSec = res.bestLag / envRate;
    correlation = res.correlation;
  } else {
    const maxLagSamples = Math.max(1, Math.round(maxLagSec * sampleRate));
    const coarseStep = Math.max(1, Math.round(sampleRate * 0.002));
    const res = computeNormalizedCrossCorrelationLag(refSamples, testSamples, maxLagSamples, coarseStep);
    signedDriftSec = res.bestLag / sampleRate;
    correlation = res.correlation;
  }

  return {
    driftSec: Number(Math.abs(signedDriftSec).toFixed(4)),
    signedDriftSec: Number(signedDriftSec.toFixed(4)),
    correlation: Number(correlation.toFixed(4)),
    method: 'xcorr',
  };
}

export async function verifyExportedAudio(
  filePath,
  {
    targetLufs = -14,
    truePeakDbtp = -1,
    requireNonSilent = true,
    referenceAudioPath = null,
    maxDriftSec = 0.25,
    signal,
  } = {},
) {
  const probeRes = await runCommandCapture(
    'ffprobe',
    ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', filePath],
    { signal, timeoutMs: 25_000 },
  );
  if (probeRes.exitCode !== 0) {
    return {
      ok: false,
      hasAudio: false,
      nonSilent: false,
      driftSec: 0,
      targetLufs,
      lufs: null,
      truePeak: null,
      summary: 'Audio verification failed: ffprobe could not read file',
    };
  }
  const parsed = JSON.parse(probeRes.stdout || '{}');
  const streams = parsed.streams || [];
  const audioStream = streams.find((s) => s.codec_type === 'audio');
  const videoStream = streams.find((s) => s.codec_type === 'video');

  if (!audioStream) {
    return {
      ok: false,
      hasAudio: false,
      nonSilent: false,
      driftSec: 0,
      targetLufs,
      lufs: null,
      truePeak: null,
      summary: 'Audio verification failed: no audio stream present',
    };
  }

  const vDur = Number(videoStream?.duration || parsed.format?.duration || 0);
  const aDur = Number(audioStream?.duration || parsed.format?.duration || 0);
  let driftSec = vDur > 0 && aDur > 0 ? Number(Math.abs(vDur - aDur).toFixed(4)) : 0;
  let signedDriftSec = undefined;
  let correlation = undefined;
  let driftMethod = 'duration';

  if (referenceAudioPath) {
    const xcorr = await computeAudioCrossCorrelationDrift(filePath, referenceAudioPath, {
      maxLagSec: Math.max(2.0, maxDriftSec * 4),
      signal,
    });
    driftSec = xcorr.driftSec;
    signedDriftSec = xcorr.signedDriftSec;
    correlation = xcorr.correlation;
    driftMethod = 'xcorr';
  }

  const driftOk = driftSec <= maxDriftSec;

  const measureRes = await runCommandCapture(
    'ffmpeg',
    [
      '-v',
      'info',
      '-i',
      filePath,
      '-af',
      `volumedetect,loudnorm=I=${targetLufs}:TP=${truePeakDbtp}:LRA=11:print_format=json`,
      '-f',
      'null',
      NULL_SINK,
    ],
    { signal, timeoutMs: 45_000 },
  );
  if (measureRes.exitCode !== 0) {
    return {
      ok: false,
      hasAudio: true,
      nonSilent: false,
      driftSec,
      ...(signedDriftSec !== undefined ? { signedDriftSec } : {}),
      ...(correlation !== undefined ? { correlation } : {}),
      driftMethod,
      targetLufs,
      lufs: null,
      truePeak: null,
      summary: `Audio verification failed: ffmpeg loudness probe exited with code ${measureRes.exitCode}`,
    };
  }
  const logText = `${measureRes.stderr || ''}\n${measureRes.stdout || ''}`;
  const maxMatch = logText.match(/max_volume:\s*(-?[0-9.]+)\s*dB/i);
  const maxVolumeDb = maxMatch ? Number(maxMatch[1]) : null;
  const nonSilent = maxVolumeDb === null ? true : maxVolumeDb > -75;

  let lufs = null;
  let truePeak = null;
  const jsonBlocks = logText.match(/\{[\s\S]*?"input_i"[\s\S]*?\}/g);
  if (jsonBlocks && jsonBlocks.length > 0) {
    try {
      const ln = JSON.parse(jsonBlocks[jsonBlocks.length - 1]);
      const parsedI = Number(ln.input_i);
      const parsedTp = Number(ln.input_tp);
      if (Number.isFinite(parsedI)) lufs = Number(parsedI.toFixed(1));
      if (Number.isFinite(parsedTp)) truePeak = Number(parsedTp.toFixed(1));
    } catch {
      // ignore json parse failure
    }
  }

  const ok = Boolean(audioStream && driftOk && (!requireNonSilent || nonSilent));
  let summary;
  if (!driftOk) {
    summary = `Audio verification failed · drift ${driftSec.toFixed(3)}s exceeds ${maxDriftSec}s limit`;
  } else if (requireNonSilent && !nonSilent) {
    summary = 'Audio verification failed · audio stream is silent';
  } else if (lufs !== null) {
    summary = `Audio verified · ${lufs.toFixed(1)} LUFS`;
  } else if (nonSilent) {
    summary = 'Audio verified · present';
  } else {
    summary = 'Audio verified · silent bed';
  }

  return {
    ok,
    hasAudio: true,
    nonSilent,
    driftSec,
    ...(signedDriftSec !== undefined ? { signedDriftSec } : {}),
    ...(correlation !== undefined ? { correlation } : {}),
    driftMethod,
    targetLufs,
    lufs,
    truePeak,
    summary,
  };
}

// ============================================================================
// FFmpeg Filter & Color Escaping Helpers
// ============================================================================
