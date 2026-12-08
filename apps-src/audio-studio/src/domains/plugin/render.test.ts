import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { ProjectDoc } from '../../shared/contract';
import { createTestSineVoiceFactory, renderProject, type RenderDeps } from '../render/core/mix';
import { runMixKernelInWorker } from '../render/core/contract-writer';
import { prepareLaneCache, readLaneBuffer, commitLaneCache, discardLaneCache } from '../render/core/lane-buffer-cache';
import { installCurated } from './registry';
import { loadPluginResources } from './store';
import { renderPluginLane } from './offline';

let dir = '';
afterEach(async () => { if (dir) await fs.rm(dir, { recursive: true, force: true }); });
describe('hosted WAM render and lane cache', () => {
  it('matches cold and cached bytes with inserts, automation, duck and pump', async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'aus-wam-render-'));
    const synth = await installCurated(dir, 'studio-sine'), effect = await installCurated(dir, 'studio-saturator');
    const doc: ProjectDoc = { schema: 'aus.project/1', slug: 'x', title: 'X', revision: 1, sampleRate: 8000, tempo: { bpm: 300, sig: [4,4] }, bars: 1, nextId: {}, samples: [], sections: [],
      instruments: [{ id: 'ins1', name: 'Sine', engine: 'wam', plugin: synth.pin, params: { gain: 0.4 }, version: 1 }],
      patterns: [{ id: 'pat1', name: 'Note', instrumentId: 'ins1', lengthBeats: 4, notes: [{ id: 'n1', pitch: 48, startBeat: 0, durBeats: 1, velocity: 0.8 }] }],
      lanes: [
        { id: 'lane1', name: 'Lead', kind: 'instrument', instrumentId: 'ins1', stem: 'lead', gainDb: 0, pan: 0, mute: false, solo: false, inserts: [{ slot: 1, plugin: effect.pin, params: { gain: 0.5 }, state: { gain: 0.5 } }], duck: { sourceLaneId: 'lane2', depth: 0.3, releaseMs: 100 } },
        { id: 'lane2', name: 'Side', kind: 'instrument', instrumentId: 'ins1', stem: 'side', gainDb: 0, pan: 0, mute: false, solo: false },
      ],
      clips: [{ id: 'c1', laneId: 'lane1', startBeat: 0, lengthBeats: 4, source: { kind: 'pattern', patternId: 'pat1' }, offsetBeats: 0, loop: false, gainDb: 0 }, { id: 'c2', laneId: 'lane2', startBeat: 0, lengthBeats: 4, source: { kind: 'pattern', patternId: 'pat1' }, offsetBeats: 0, loop: false, gainDb: 0 }],
      automation: [{ target: 'lane1', param: 'lane.ins1.gain', points: [{ beat: 0, value: 0.3 }, { beat: 1, value: 0.6 }] }], master: { pump: { source: 'lane2', depth: 0.2, attackMs: 5, releaseMs: 100 } },
    };
    const projectDir = path.join(dir, 'projects', 'x'); await fs.mkdir(projectDir, { recursive: true }); await fs.writeFile(path.join(projectDir, 'head.json'), '{}');
    const deps: RenderDeps = {
      runKernel: runMixKernelInWorker,
      verifyWam: async (pin) => { const { descriptor } = await loadPluginResources(dir, pin); return { deterministic: descriptor.determinism === 'deterministic', tailSec: descriptor.tailSec }; },
      runWam: async (pin, state, input, events, sampleRate, signal, automation, seed) => {
        const plugin = await loadPluginResources(dir, pin);
        return renderPluginLane({ descriptor: plugin.descriptor, resources: plugin.resources, state: state ?? plugin.descriptor.state, input, events, automation, seed, sampleRate }, 30000, signal);
      },
      laneCache: {
        read: (lane, key) => readLaneBuffer(projectDir, lane, key), prepare: () => prepareLaneCache(projectDir),
        commit: (stage, entries, signal) => commitLaneCache(path.join(dir, 'projects'), projectDir, stage, entries, 10_000_000, signal), discard: discardLaneCache,
      },
    };
    const cold = await renderProject(doc, {}, deps);
    expect(cold.peakDbfs).toBeGreaterThan(-60);
    const warm = await renderProject(doc, {}, deps);
    expect(warm.mix).toEqual(cold.mix);
    expect(warm.laneCache?.hits).toEqual(['lane1', 'lane2']);
    const shorterDeps: RenderDeps = { ...deps, verifyWam: async () => ({ deterministic: true, tailSec: 0.25 }) };
    const shorter = await renderProject(doc, {}, shorterDeps);
    expect(shorter.laneCache?.misses).toEqual(['lane1', 'lane2']);
    const shorterWarm = await renderProject(doc, {}, shorterDeps);
    const shorterUncached = await renderProject(doc, {}, { ...shorterDeps, laneCache: undefined });
    expect(shorterWarm.mix).toEqual(shorter.mix);
    expect(shorterUncached.mix).toEqual(shorter.mix);
    await renderProject(doc, {}, deps); // Restore the default-length cache for the following checks.
    const unstableDeps: RenderDeps = { ...deps, verifyWam: async (pin) => pin.id !== 'studio-saturator' };
    const uncached = await renderProject(doc, {}, unstableDeps);
    expect(uncached.laneCache?.misses).toContain('lane1');
    expect(uncached.laneCache?.hits).toContain('lane2');
    const changed = structuredClone(doc); changed.lanes[0].inserts![0].state.gain = 0.1;
    const edited = await renderProject(changed, {}, deps);
    expect(edited.laneCache?.misses).toContain('lane1');
    const eighthMeter = structuredClone(doc); eighthMeter.tempo.sig = [4, 8];
    let valueAtBeatOne: number | undefined;
    await renderProject(eighthMeter, {}, { ...deps, laneCache: undefined, runWam: async (...args) => {
      if (args[6]?.length) valueAtBeatOne = args[6][0].values[800];
      return deps.runWam!(...args);
    } });
    expect(valueAtBeatOne).toBeCloseTo(0.6);
    const gained = structuredClone(doc); gained.clips[0].gainDb = -3;
    await expect(renderProject(gained, {}, deps)).rejects.toThrow(/Clip c1 on lane lane1.*lane gain/);
  });
  it('keeps WAM boundary release and insert tails independent of unrelated voices', async () => {
    const synth = { id: 'synth', version: '1', sha256: 'a'.repeat(64) }, fx = { id: 'effect', version: '1', sha256: 'b'.repeat(64) };
    const doc: ProjectDoc = { schema: 'aus.project/1', slug: 'tail', title: 'Tail', revision: 1, sampleRate: 8000, tempo: { bpm: 120, sig: [4, 4] }, bars: 1, nextId: {}, samples: [], sections: [],
      instruments: [{ id: 'ins1', name: 'WAM', engine: 'wam', plugin: synth, params: {}, version: 1 }],
      patterns: [{ id: 'pat1', name: 'Sustain', instrumentId: 'ins1', lengthBeats: 4, notes: [{ id: 'n1', pitch: 48, startBeat: 0, durBeats: 4, velocity: 1 }] }],
      lanes: [{ id: 'lane1', name: 'WAM', kind: 'instrument', instrumentId: 'ins1', stem: 'wam', gainDb: 0, pan: 0, mute: false, solo: false }],
      clips: [{ id: 'c1', laneId: 'lane1', startBeat: 0, lengthBeats: 4, source: { kind: 'pattern', patternId: 'pat1' }, offsetBeats: 0, loop: false, gainDb: 0 }] };
    const calls: Array<{ id: string; frames: number; events: Array<{ frame: number; type: string; data: unknown }> }> = [];
    const deps: RenderDeps = { createVoice: createTestSineVoiceFactory(), verifyWam: async (pin) => ({ deterministic: true, tailSec: pin.id === 'synth' ? 1 : 0.5 }),
      runWam: async (pin, _state, input, events) => {
        calls.push({ id: pin.id, frames: input[0].length, events });
        const out: [Float32Array, Float32Array] = [new Float32Array(input[0].length), new Float32Array(input[0].length)];
        for (let i = 0; i < out[0].length; i++) out[0][i] = out[1][i] = pin.id === 'synth' ? (i < 16000 ? 0.2 : 0.1) : (input[0][i] + (i >= 16000 ? 0.1 : 0));
        return out;
      } };
    const alone = await renderProject(doc, { stems: true }, deps);
    expect(alone.durationSec).toBe(3);
    expect(calls[0].frames).toBe(24000);
    expect(alone.stems[0].wav.slice(44 + 16000 * 6, 44 + 24000 * 6).some((byte) => byte !== 0)).toBe(true);
    expect(calls[0].events.some((event) => event.frame === 16000 && (event.data as { bytes?: number[] }).bytes?.[0] === 0x80)).toBe(true);
    const mixed = structuredClone(doc);
    mixed.instruments.push({ id: 'ins2', name: 'Native', engine: 'fm', params: {}, version: 1 });
    mixed.patterns.push({ id: 'pat2', name: 'Native', instrumentId: 'ins2', lengthBeats: 4, notes: [{ id: 'n2', pitch: 52, startBeat: 0, durBeats: 1, velocity: 1 }] });
    mixed.lanes.push({ id: 'lane2', name: 'Native', kind: 'instrument', instrumentId: 'ins2', stem: 'native', gainDb: 0, pan: 0, mute: false, solo: false, inserts: [{ slot: 1, plugin: fx, params: {}, state: {} }] });
    mixed.clips.push({ id: 'c2', laneId: 'lane2', startBeat: 0, lengthBeats: 4, source: { kind: 'pattern', patternId: 'pat2' }, offsetBeats: 0, loop: false, gainDb: 0 });
    calls.length = 0;
    const together = await renderProject(mixed, { stems: true }, deps);
    expect(calls.find((call) => call.id === 'synth')?.frames).toBe(24000);
    expect(calls.find((call) => call.id === 'effect')?.frames).toBe(20000);
    expect(together.stems.find((stem) => stem.lane === 'lane1')?.wav).toEqual(alone.stems.find((stem) => stem.lane === 'lane1')?.wav);
    const effectStem = together.stems.find((stem) => stem.lane === 'lane2')!.wav;
    expect(effectStem.slice(44 + 16000 * 6, 44 + 20000 * 6).some((byte) => byte !== 0)).toBe(true);
    for (const [declared, expected] of [[-5, 16000], [20, 80000]] as const) {
      calls.length = 0;
      await renderProject(doc, {}, { ...deps, verifyWam: async () => ({ deterministic: true, tailSec: declared }) });
      expect(calls[0].frames).toBe(expected);
    }
  });

});
