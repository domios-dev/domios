import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { serve } from '@hono/node-server';
import { afterEach, describe, expect, it } from 'vitest';
import { createServerApp } from '../../server/app';
import { hasDomiosOpenApp, hasOpenProjectHandle, openLinkedApp } from '../../src/app/domios';
import { decodeWav } from '../../src/domains/render/core/wav';

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const AUS_BIN = path.join(REPO_ROOT, 'bin', 'aus.mjs');

function encodeMonoWav16(samples: Float32Array, sampleRate = 48000): Buffer {
  const frames = samples.length;
  const dataBytes = frames * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < frames; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i]));
    buf.writeInt16LE(Math.round(clamped * 32767), 44 + i * 2);
  }
  return buf;
}

/** Deterministic 220 Hz pitched tone with 3 decaying harmonics. */
function generatePitchedTone(sampleRate = 48000, durationSec = 1.5, f0 = 220): Float32Array {
  const n = Math.round(sampleRate * durationSec);
  const out = new Float32Array(n);
  const ln1000 = Math.log(1000);
  for (let i = 0; i < n; i++) {
    const t = i / sampleRate;
    const attack = t < 0.005 ? t / 0.005 : 1;
    const sample =
      0.5 * Math.exp((-ln1000 * t) / 2.2) * Math.sin(2 * Math.PI * f0 * t) +
      0.24 * Math.exp((-ln1000 * t) / 1.4) * Math.sin(2 * Math.PI * f0 * 2 * t) +
      0.11 * Math.exp((-ln1000 * t) / 0.9) * Math.sin(2 * Math.PI * f0 * 3 * t);
    out[i] = sample * attack;
  }
  return out;
}

/** Deterministic 1-bar (2.0 s at 120 bpm) 4-hit drum loop (kick / snare / kick / snare). */
function generateDrumLoop(sampleRate = 48000, bpm = 120): Float32Array {
  const barSec = (4 * 60) / bpm;
  const n = Math.round(sampleRate * barSec);
  const out = new Float32Array(n);
  let seed = 0x1337beef;
  const nextRand = () => {
    seed = (seed ^ (seed << 13)) >>> 0;
    seed = (seed ^ (seed >>> 17)) >>> 0;
    seed = (seed ^ (seed << 5)) >>> 0;
    return (seed / 0xffffffff) * 2 - 1;
  };

  for (let hit = 0; hit < 4; hit++) {
    const start = Math.round(((hit * barSec) / 4) * sampleRate);
    const len = Math.round(0.14 * sampleRate);
    for (let i = 0; i < len && start + i < n; i++) {
      const t = i / sampleRate;
      const env = Math.exp(-t * 32);
      const sig =
        hit % 2 === 0
          ? Math.sin(2 * Math.PI * (140 * Math.exp(-t * 25) + 45) * t)
          : 0.6 * nextRand() + 0.4 * Math.sin(2 * Math.PI * 210 * t);
      out[start + i] += 0.72 * env * sig;
    }
  }
  return out;
}

function computeRmsDbfs(channels: Float64Array[]): number {
  let sumSq = 0;
  let count = 0;
  for (const ch of channels) {
    for (let i = 0; i < ch.length; i++) {
      sumSq += ch[i] * ch[i];
    }
    count += ch.length;
  }
  if (count === 0) return -Infinity;
  const rms = Math.sqrt(sumSq / count);
  return rms > 0 ? 20 * Math.log10(rms) : -Infinity;
}

async function runAus(
  args: string[],
  opts: { baseUrl: string; cwd: string; project?: string },
): Promise<{ code: number; stdout: string; stderr: string }> {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    AUS_URL: opts.baseUrl,
  };
  if (opts.project !== undefined) {
    env.AUS_PROJECT = opts.project;
  } else {
    delete env.AUS_PROJECT;
  }

  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [AUS_BIN, ...args], {
      cwd: opts.cwd,
      env,
      windowsHide: true,
      timeout: 30_000,
    });
    return { code: 0, stdout, stderr };
  } catch (err: unknown) {
    const e = err as { code?: number; stdout?: string; stderr?: string };
    return {
      code: typeof e.code === 'number' ? e.code : 1,
      stdout: e.stdout ?? '',
      stderr: e.stderr ?? '',
    };
  }
}

describe('Fresh-agent CLI acceptance flow (all slices integrated)', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  it('drives the full owner acceptance flow via the real CLI entrypoint', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'aus-acceptance-'));
    const workspaceDir = path.join(tmpRoot, 'workspace');
    const agentCwd = path.join(tmpRoot, 'agent-cwd');
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.mkdir(agentCwd, { recursive: true });

    // Disable idle autosave inside the test so explicit save/render is deterministic
    await fs.writeFile(
      path.join(workspaceDir, 'aus.config.json'),
      JSON.stringify({ autosaveIdleSec: 0, sampleRate: 48000, renderKeep: 5 }, null, 2),
      'utf8',
    );

    const tonePath = path.join(agentCwd, 'tone.wav');
    const drumsPath = path.join(agentCwd, 'drums.wav');
    await fs.writeFile(tonePath, encodeMonoWav16(generatePitchedTone()));
    await fs.writeFile(drumsPath, encodeMonoWav16(generateDrumLoop()));

    // Start real in-process backend; every domain is auto-discovered (more may be added over time)
    const { app, loadedDomains } = await createServerApp({ workspaceDir });
    expect(loadedDomains).toEqual(expect.arrayContaining(['analysis', 'arrange', 'library', 'render', 'sequencer', 'synth']));

    const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 });
    const port = await new Promise<number>((resolve) => {
      if (server.listening) {
        resolve((server.address() as AddressInfo).port);
      } else {
        server.once('listening', () => resolve((server.address() as AddressInfo).port));
      }
    });
    const baseUrl = `http://127.0.0.1:${port}`;

    cleanups.push(async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await fs.rm(tmpRoot, { recursive: true, force: true });
    });

    const cli = (args: string[]) => runAus(args, { baseUrl, cwd: agentCwd });

    // 1. Doctor
    const doctorRes = await cli(['doctor', '--json']);
    expect(doctorRes.code, doctorRes.stderr).toBe(0);
    const doctor = JSON.parse(doctorRes.stdout) as { ok: boolean; backend: { domains: string[] } };
    expect(doctor.ok).toBe(true);
    expect(doctor.backend.domains).toEqual(loadedDomains);

    // 2. Project new + use + set (8 bars at 120 bpm 4/4 = 16.0 s)
    expect((await cli(['project', 'new', 'demo', '--title', 'Acceptance Demo', '--json'])).code).toBe(0);
    expect((await cli(['project', 'use', 'demo'])).code).toBe(0);
    expect((await cli(['project', 'set', '--bpm', '120', '--sig', '4/4', '--bars', '8'])).code).toBe(0);

    // 3. Import tone (smp1) and 1-bar 4-hit drum loop (smp2)
    const addTone = await cli(['sample', 'add', tonePath, '--name', 'Tone', '--json']);
    expect(addTone.code, addTone.stderr).toBe(0);
    const smpTone = JSON.parse(addTone.stdout).sample.id as string;
    expect(smpTone).toBe('smp1');

    const addDrums = await cli(['sample', 'add', drumsPath, '--name', 'Drums', '--json']);
    expect(addDrums.code, addDrums.stderr).toBe(0);
    const smpDrums = JSON.parse(addDrums.stdout).sample.id as string;
    expect(smpDrums).toBe('smp2');

    // 4. Analyse pitched tone
    const analysisShow = await cli(['analysis', 'show', smpTone]);
    expect(analysisShow.code, analysisShow.stderr).toBe(0);
    expect(analysisShow.stdout).toContain('@aus-analysis 1');
    expect(analysisShow.stdout).toContain('f0: median=');

    // 5. Fit matching synth instrument (additive AND auto) using REAL synth.createVoice -> fit_error < 0.15
    const fitAdditive = await cli(['analysis', 'fit', smpTone, '--engine', 'additive', '--name', 'Lead Additive', '--json']);
    expect(fitAdditive.code, fitAdditive.stderr).toBe(0);
    const fitAddData = JSON.parse(fitAdditive.stdout) as {
      instrumentId: string;
      engine: string;
      verified: boolean;
      fitError: number;
    };
    expect(fitAddData.instrumentId).toBe('ins1');
    expect(fitAddData.engine).toBe('additive');
    expect(fitAddData.verified).toBe(true);
    expect(fitAddData.fitError).toBeLessThan(0.15);

    const fitAuto = await cli(['analysis', 'fit', smpTone, '--engine', 'auto', '--name', 'Lead Auto', '--json']);
    expect(fitAuto.code, fitAuto.stderr).toBe(0);
    const fitAutoData = JSON.parse(fitAuto.stdout) as {
      instrumentId: string;
      verified: boolean;
      fitError: number;
    };
    expect(fitAutoData.instrumentId).toBe('ins2');
    expect(fitAutoData.verified).toBe(true);
    expect(fitAutoData.fitError).toBeLessThan(0.15);

    // 6. Write an 8-bar part with the fitted instrument
    const patNew = await cli(['pattern', 'new', '--name', 'Lead 8-bar', '--len', '8bar', '--inst', 'ins1', '--json']);
    expect(patNew.code, patNew.stderr).toBe(0);

    const noteAdd = await cli([
      'note',
      'add',
      'pat1',
      'A3@1:1/2b v0.90',
      'C4@1:3/2b v0.85',
      'E4@2:1/4b v0.85',
      'D4@3:1/2b v0.85',
      'C4@3:3/2b v0.80',
      'A3@4:1/4b v0.85',
      'A3@5:1/2b v0.90',
      'E4@5:3/2b v0.88',
      'G4@6:1/4b v0.85',
      'E4@7:1/2b v0.85',
      'C4@7:3/2b v0.80',
      'A3@8:1/4b v0.90',
    ]);
    expect(noteAdd.code, noteAdd.stderr).toBe(0);

    expect((await cli(['lane', 'add', 'Lead', '--kind', 'instrument', '--inst', 'ins1'])).code).toBe(0);
    expect((await cli(['clip', 'add', '--lane', 'lane1', '--pat', 'pat1', '--at', '@1:1', '--len', '8bar'])).code).toBe(0);

    // 7. Auto-slice drum loop and loop it across 8 bars on an audio lane
    const sliceAuto = await cli(['slice', 'auto', smpDrums, '--json']);
    expect(sliceAuto.code, sliceAuto.stderr).toBe(0);
    const sliceData = JSON.parse(sliceAuto.stdout) as { slices: Array<{ id: string }> };
    expect(sliceData.slices.length).toBeGreaterThanOrEqual(4);

    expect((await cli(['lane', 'add', 'Drums', '--kind', 'audio'])).code).toBe(0);
    expect(
      (await cli(['clip', 'add', '--lane', 'lane2', '--smp', smpDrums, '--at', '@1:1', '--len', '8bar', '--loop'])).code,
    ).toBe(0);

    // 8. Cross-slice B + E full-detail arrangement apply: add, modify, and remove notes in pat1
    const arrFull = await cli(['arrange', '--detail', 'full']);
    expect(arrFull.code, arrFull.stderr).toBe(0);
    expect(arrFull.stdout).toContain('  n1 A3 @1:1 2b v0.90');
    expect(arrFull.stdout).toContain('  n2 C4 @1:3 2b v0.85');

    const editedArr = arrFull.stdout
      .split('\n')
      .filter((line) => !/^\s+n2\s/.test(line)) // delete n2
      .map((line) => (/^\s+n1\s/.test(line) ? line.replace(' A3 ', ' B3 ') : line)) // change n1 pitch
      .concat(['  + D4 @1:3 2b v0.82']) // add new note
      .join('\n');
    const editPath = path.join(agentCwd, 'arr-edit.txt');
    await fs.writeFile(editPath, editedArr, 'utf8');

    const applyArr = await cli(['arrange', 'apply', editPath]);
    expect(applyArr.code, applyArr.stderr).toBe(0);
    expect(applyArr.stdout).toContain('applied 3 ops');

    const patAfter = await cli(['pattern', 'show', 'pat1', '--json']);
    expect(patAfter.code, patAfter.stderr).toBe(0);
    const patObj = JSON.parse(patAfter.stdout) as { notes: Array<{ id: string; pitch: number }> };
    expect(patObj.notes.find((n) => n.id === 'n2')).toBeUndefined();
    expect(patObj.notes.find((n) => n.id === 'n1')?.pitch).toBe(59); // B3 = MIDI 59
    expect(patObj.notes.some((n) => n.pitch === 62)).toBe(true); // D4 added

    // 9. Export deterministic WAV (and stems) with real C voices and A's PCM
    const exportRes = await cli(['export', 'wav', '--out', 'exports/acceptance.wav', '--bars', '1..9', '--stems', '--json']);
    expect(exportRes.code, exportRes.stderr).toBe(0);
    const exportData = JSON.parse(exportRes.stdout) as {
      out: string;
      durationSec: number;
      sha256: string;
      stems: Array<{ name: string; path: string }>;
    };
    expect(exportData.durationSec).toBeGreaterThanOrEqual(16.0);
    expect(exportData.stems).toHaveLength(2);

    // Exports land relative to the caller's CWD and the CLI prints absolute paths (gap a)
    expect(path.isAbsolute(exportData.out)).toBe(true);
    expect(path.resolve(exportData.out)).toBe(path.resolve(agentCwd, 'exports/acceptance.wav'));
    const wavAbsPath = exportData.out;
    const wavBytes = new Uint8Array(await fs.readFile(wavAbsPath));
    const decoded = decodeWav(wavBytes);
    const durationSec = decoded.frames / decoded.sampleRate;
    const rmsDbfs = computeRmsDbfs(decoded.channels);

    expect(durationSec).toBeGreaterThanOrEqual(16.0);
    expect(rmsDbfs).toBeGreaterThan(-40);

    // Every stem is also non-silent
    for (const stem of exportData.stems) {
      const stemBytes = new Uint8Array(await fs.readFile(path.isAbsolute(stem.path) ? stem.path : path.resolve(agentCwd, stem.path)));
      const stemDecoded = decodeWav(stemBytes);
      expect(computeRmsDbfs(stemDecoded.channels)).toBeGreaterThan(-55);
    }

    // 10. Save, render contract (worker_thread), and info (Video Studio link contract)
    const renderRes = await cli(['render', '--json']);
    expect(renderRes.code, renderRes.stderr).toBe(0);
    const renderData = JSON.parse(renderRes.stdout) as { revision: number; sha256: string; path: string };

    const infoRes = await cli(['info', '--json']);
    expect(infoRes.code, infoRes.stderr).toBe(0);
    const infoData = JSON.parse(infoRes.stdout) as {
      renderStatus: string;
      latestRender: { revision: number; sha256: string };
      link: { renderRoot: string; latest: string; library: { readOnly: boolean; importMode: string } };
    };
    expect(infoData.renderStatus).toBe('current');
    expect(infoData.latestRender.revision).toBe(renderData.revision);
    expect(infoData.latestRender.sha256).toBe(renderData.sha256);
    expect(infoData.link.library.readOnly).toBe(true);
    expect(infoData.link.library.importMode).toBe('reference');

    // 11. Stale revision conflict (409) prints single sentence and exits 1
    const staleRes = await cli(['project', 'set', '--bpm', '125', '--expect-rev', '0']);
    expect(staleRes.code).toBe(1);
    expect(staleRes.stderr.trim()).toMatch(/^project changed \(rev \d+\), re-read with aus status$/);
  });

  it('feature-detects window.domios.openApp and open_project handle cleanly with fallback', async () => {
    const prevWindow = (globalThis as { window?: unknown }).window;
    try {
      (globalThis as { window?: unknown }).window = {};
      expect(hasDomiosOpenApp()).toBe(false);
      expect(hasOpenProjectHandle()).toBe(false);
      expect(await openLinkedApp('audio-studio', { project: 'demo' })).toBe(false);

      const calls: Array<{ slug: string; opts: unknown }> = [];
      (globalThis as { window?: unknown }).window = {
        domios: {
          onHandle: () => () => {},
          openApp: async (slug: string, opts?: unknown) => {
            calls.push({ slug, opts });
          },
        },
      };
      expect(hasDomiosOpenApp()).toBe(true);
      expect(hasOpenProjectHandle()).toBe(true);
      expect(await openLinkedApp('audio-studio', { project: 'demo', target: 'lane1' })).toBe(true);
      expect(calls).toEqual([
        { slug: 'audio-studio', opts: { handle: 'open_project', payload: { project: 'demo', target: 'lane1' } } },
      ]);
    } finally {
      if (prevWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        (globalThis as { window?: unknown }).window = prevWindow;
      }
    }
  });
});
