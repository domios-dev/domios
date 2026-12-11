import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { decodeWav, slicePcm } from '../library/core/wav';
import { applyReverb, applyDelay } from '../render/core/fx/space-pump';
import { applyHpfStereo } from '../render/core/fx/biquad';
import { bundledLibraryDir } from '../../shared/bundled-library';
import type { AutoParam, DomainModule, Instrument, ProjectDoc } from '../../shared/contract';
import { BUILT_IN_ENGINE_MAP, defaultParamsForEngine } from '../synth/core/registry';
import { createVoiceFromGraph } from '../synth/core/graph';
import { renderProject } from '../render/core/mix';
import { mutate } from '../synth/core/variants';
import { parsePitch } from '../synth/core/dsp-math';
import { encodeWav24, renderNotes } from '../synth/core/render-notes';
import { measureListenWindow } from '../review/core/listen';
import { renderPluginLane, type WamEvent } from '../plugin/offline';
import { loadPluginResources } from '../plugin/store';
import { installBundledPlugin } from '../plugin/bundled';
import { assertEssence } from './schema.mjs';

const essenceDir = path.join(bundledLibraryDir, 'essences');
const entries = fs.readdirSync(essenceDir).filter(name => name.endsWith('.json')).sort()
  .map(name => assertEssence(JSON.parse(fs.readFileSync(path.join(essenceDir, name), 'utf8')), name));
function lookup(id: string) { return entries.find(entry => entry.id === id); }
function resolveAsset(workspace: string, entry: any) {
  const root = fs.realpathSync(path.join(workspace, 'assets'));
  const file = fs.realpathSync(path.join(root, entry.recipe.asset));
  if (!file.startsWith(root + path.sep)) throw new Error('Asset escapes the asset directory.');
  const bytes = fs.readFileSync(file);
  if (crypto.createHash('sha256').update(bytes).digest('hex') !== entry.recipe.sha256) throw new Error('Asset hash does not match the essence.');
  return { file, bytes };
}
function nativeInstrument(entry: any): Instrument {
  const engine = BUILT_IN_ENGINE_MAP.get(entry.recipe.engine);
  if (!engine) throw new Error('Unsupported engine');
  const params = { ...defaultParamsForEngine(engine), ...entry.recipe.patch };
  if (!Object.hasOwn(entry.recipe.patch, 'noise.env') && Object.hasOwn(entry.recipe.patch, 'amp.env')) params['noise.env'] = params['amp.env'];
  return { id: 'essence', name: entry.name, engine: entry.recipe.engine, version: 1, params };
}

/** Audition composition recipes through the same arrangement renderer as projects. */
export async function renderComposition(entry: any, note: number, duration: number, rate: number): Promise<[Float32Array, Float32Array]> {
  const score = entry.recipe.composition;
  const instrument = nativeInstrument(entry);
  const delta = note - score.root;
  const notes = score.notes.map((item: any, index: number) => ({ ...item, id: `n${index + 1}`, pitch: item.pitch + delta }));
  if (notes.some((item: { pitch: number }) => item.pitch < 0 || item.pitch > 127)) throw new Error('Transposed composition note is outside MIDI 0..127.');
  const doc: ProjectDoc = {
    schema: 'aus.project/1', slug: `essence-${entry.id}`, title: entry.name, revision: 0, sampleRate: rate,
    tempo: { bpm: score.bpm, sig: [4, 4] }, bars: Math.ceil(score.beats / 4), nextId: {}, samples: [],
    instruments: [instrument], sections: [],
    patterns: [{ id: 'pat1', name: entry.name, instrumentId: instrument.id, lengthBeats: score.beats, notes }],
    lanes: [{ id: 'lane1', name: entry.name, kind: 'instrument', instrumentId: instrument.id, gainDb: 0, pan: 0, mute: false, solo: false, stem: 'essence', ...(entry.recipe.lane ?? {}) }],
    clips: [{ id: 'clip1', laneId: 'lane1', startBeat: 0, lengthBeats: score.beats, source: { kind: 'pattern', patternId: 'pat1' }, offsetBeats: 0, loop: false, gainDb: 0 }],
    master: { limit: { ceilingDb: -1 } },
    automation: score.automation.map((curve: any) => ({ target: 'lane1', param: curve.param as AutoParam, points: [{ beat: curve.startBeat, value: curve.from }, { beat: curve.endBeat, value: curve.to, curve: 'expression' as const, expression: curve.expression }] })),
  };
  const endBeat = Math.min(score.beats, duration * score.bpm / 60);
  const output = await renderProject(doc, { fromBeat: 0, toBeat: endBeat, bits: 24 }, {
    createVoice: (inst, event, sampleRate, pcm) => createVoiceFromGraph(BUILT_IN_ENGINE_MAP.get(inst.engine)!, inst, event, sampleRate, pcm),
  });
  const pcm = decodeWav(output.mix).pcm;
  const frames = Math.round(duration * rate), left = new Float32Array(frames), right = new Float32Array(frames);
  left.set(pcm.channels[0].subarray(0, frames));
  right.set((pcm.channels[1] ?? pcm.channels[0]).subarray(0, frames));
  return [left, right];
}
const domain: DomainModule = { id: 'essence', routes(api, ctx) {
  api.get('/essences/:id/asset', c => {
    const entry = lookup(c.req.param('id'));
    if (!entry || entry.recipe.type !== 'sampler') return c.json({ message: 'Unknown sampler essence.' }, 404);
    try { const asset = resolveAsset(ctx.config.workspaceDir, entry); return c.json({ path: asset.file, sha256: entry.recipe.sha256 }); }
    catch { return c.json({ message: 'Sample asset missing or invalid; run python scripts/fetch-genre-assets.py <workspace> and retry.' }, 404); }
  });
  api.post('/essences/:id/vary', async c => {
    const entry = lookup(c.req.param('id'));
    if (!entry) return c.json({ message: 'Unknown essence.' }, 404);
    const body = await c.req.json().catch(() => ({}));
    const seed = body.seed === undefined ? 1 : Number(body.seed);
    if (!Number.isSafeInteger(seed)) return c.json({ message: 'Seed must be an integer.' }, 400);
    const patch: Record<string, unknown> = {};
    if (entry.recipe.type === 'native') {
      const inst = nativeInstrument(entry), engine = BUILT_IN_ENGINE_MAP.get(inst.engine)!;
      const variant = mutate(inst, engine, { seed, amount: 0.2, only: Object.keys(entry.params) });
      for (const [key, range] of Object.entries(entry.params) as Array<[string, any]>) {
        const v = variant.params[key];
        if (typeof v !== 'number') return c.json({ message: `Invalid variation parameter ${key}.` }, 400);
        patch[key] = Math.max(range.min, Math.min(range.max, v));
      }
    } else {
      let x = seed | 0 || 1;
      for (const [key, range] of Object.entries(entry.params) as Array<[string, any]>) {
        x ^= x << 13; x ^= x >>> 17; x ^= x << 5;
        patch[key] = range.min + (range.max - range.min) * ((x >>> 0) / 4294967296);
      }
    }
    return c.json({ id: entry.id, seed, params: patch });
  });
  api.post('/essences/:id/audition', async c => {
    const entry = lookup(c.req.param('id'));
    if (!entry) return c.json({ message: 'Unknown essence.' }, 404);
    const body = await c.req.json().catch(() => ({}));
    const duration = body.duration === undefined ? (entry.recipe.composition ? entry.recipe.composition.beats * 60 / entry.recipe.composition.bpm : entry.id === 'dune-rise' ? 4 : 1.5) : Number(body.duration);
    const note = body.note === undefined ? (entry.recipe.composition ? entry.recipe.composition.root : entry.recipe.type === 'wam' ? entry.recipe.note : entry.recipe.type === 'sampler' ? entry.recipe.root : 50) : (typeof body.note === 'number' ? body.note : parsePitch(String(body.note)));
    if (!Number.isFinite(duration) || duration < 0.1 || duration > 5 || !Number.isInteger(note) || note < 0 || note > 127) return c.json({ message: 'Invalid note or duration (0.1..5 seconds).' }, 400);
    const rate = 48000, frames = Math.round(duration * rate);
    let left: Float32Array, right: Float32Array;
    if (entry.recipe.type === 'native' && entry.recipe.composition) {
      try { [left, right] = await renderComposition(entry, note, duration, rate); }
      catch (error) { return c.json({ message: (error as Error).message }, 400); }
    } else if (entry.recipe.type === 'native') {
      const inst = nativeInstrument(entry);
      const rendered = renderNotes(inst, [{ pitch: note, startSec: 0, durSec: duration, velocity: 0.8 }], { sampleRate: rate, durationSec: duration, tailSec: 0, engine: BUILT_IN_ENGINE_MAP.get(inst.engine) });
      left = rendered.left; right = rendered.right;
    } else if (entry.recipe.type === 'sampler') {
      let pcm;
      try { pcm = decodeWav(resolveAsset(ctx.config.workspaceDir, entry).bytes).pcm; }
      catch (err) { return c.json({ message: `Sample asset unavailable: ${(err as Error).message}` }, 404); }
      const engine = BUILT_IN_ENGINE_MAP.get('sampler')!;
      const inst: Instrument = { id: 'essence', name: entry.name, engine: 'sampler', version: 1, params: { ...defaultParamsForEngine(engine), ...entry.recipe.patch, sample: 'asset', 'sample.root': entry.recipe.root } };
      const slice = entry.recipe.slices?.[note - entry.recipe.root];
      if (entry.recipe.slices && !slice) return c.json({ message: 'Note is outside the mapped slice range.' }, 400);
      if (slice) {
        pcm = slicePcm(pcm, slice.startSec, slice.endSec);
        const key = ['C','C#','D','D#','E','F','F#','G','G#','A','A#','B'][note % 12] + (Math.floor(note / 12) - 1);
        inst.params.map = { [key]: { slice: 'asset' } };
      }
      const rendered = renderNotes(inst, [{ pitch: note, startSec: 0, durSec: duration, velocity: 0.8 }], { sampleRate: rate, durationSec: duration, tailSec: 0, engine, pcm: id => id === 'asset' ? pcm : undefined });
      left = rendered.left; right = rendered.right;
    } else if (entry.recipe.type === 'effect') {
      // A short, repeatable dry pluck drives the same bus DSP as the mixer.
      const input = new Float64Array(frames);
      for (let i = 0; i < Math.min(frames, rate / 4); i++) input[i] = 0.2 * Math.sin(2 * Math.PI * 220 * i / rate) * Math.exp(-i / (rate * 0.05));
      const l = input.slice(), r = input.slice(), bus = entry.recipe.bus, sends = entry.recipe.lane.sends ?? {};
      if (bus.reverb && sends.reverb) {
        const wet = applyReverb(input, input, rate, bus.reverb), gain = sends.reverb * 10 ** (bus.reverb.mixGainDb / 20);
        applyHpfStereo(wet.left, wet.right, bus.reverb.hpfHz, rate);
        for (let i = 0; i < frames; i++) { l[i] += wet.left[i] * gain; r[i] += wet.right[i] * gain; }
      }
      if (bus.delay && sends.delay) {
        const wet = applyDelay(input, input, rate, 120, bus.delay);
        for (let i = 0; i < frames; i++) { l[i] += (wet.left[i] - input[i]) * sends.delay; r[i] += (wet.right[i] - input[i]) * sends.delay; }
      }
      left = Float32Array.from(l); right = Float32Array.from(r);
    } else {
      const { pin } = await installBundledPlugin(ctx.config.workspaceDir, entry.recipe.plugin);
      const { descriptor, resources } = await loadPluginResources(ctx.config.workspaceDir, pin);
      const events: WamEvent[] = Object.entries(entry.recipe.state).map(([id, value]) => ({ frame: 0, type: 'wam-automation', data: { id, value, normalized: false } }));
      events.push({ frame: 0, type: 'wam-midi', data: { bytes: [0x90, note, 102] } });
      [left, right] = await renderPluginLane({ descriptor, resources, sampleRate: rate, input: [new Float32Array(frames), new Float32Array(frames)], events, state: entry.recipe.state });
    }
    const pcm = { sampleRate: rate, channels: [left, right] };
    const { loudness, measurement } = measureListenWindow(pcm);
    return c.json({ id: entry.id, note, duration, wav: Buffer.from(encodeWav24(left, right, rate)).toString('base64'), metrics: { loudnessLufs: loudness.loudnessLufs, peakDbfs: loudness.peakDbfs, clipping: measurement.clipping, pitch: measurement.analysis.f0 } });
  });
} };
export default domain;
