import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { analysePcm } from '../analysis/core/analyse';
import { resamplePitchPcm } from '../library/core/process';
import { renderSamplePngs } from '../perception/core/look';
import { parsePitch } from '../synth/core/dsp-math';
import type { PluginPin, ProjectDoc } from '../../shared/contract';
import { listPlugins, loadPluginResources } from './store';
import { renderPluginLane, type WamEvent } from './offline';

export async function probePlugin(workspace: string, target: string, options: { doc?: ProjectDoc; note?: string; duration?: number; params?: Record<string, number> }) {
  const pitch = parsePitch(options.note ?? 'C2');
  const duration = options.duration ?? 2;
  if (pitch === null || !Number.isFinite(duration) || duration < 0.1 || duration > 5) throw new Error('Probe note or duration is invalid (duration must be 0.1..5 seconds).');
  const lane = options.doc?.lanes.find((item) => item.id === target);
  const chain: Array<{ pin: PluginPin; params: Record<string, number>; state?: Record<string, unknown> }> = [];
  if (lane) {
    const instrument = options.doc?.instruments.find((item) => item.id === lane.instrumentId);
    if (instrument?.plugin) chain.push({ pin: instrument.plugin, params: Object.fromEntries(Object.entries(instrument.params).filter((entry): entry is [string, number] => typeof entry[1] === 'number')), state: instrument.pluginState });
    for (const insert of lane.inserts ?? []) chain.push({ pin: insert.plugin, params: insert.params, state: insert.state });
    if (!chain.length) throw new Error('Lane has no WAM plugins to probe.');
  } else {
    const [id, version] = target.split('@');
    const matches = (await listPlugins(workspace)).filter((item) => item.pin.id === id && (!version || item.pin.version === version));
    if (matches.length !== 1) throw new Error('Select one installed plugin version using id@version.');
    chain.push({ pin: matches[0].pin, params: {}, state: matches[0].descriptor.state });
  }
  const rate = 48000;
  const installed = await Promise.all(chain.map((item) => loadPluginResources(workspace, item.pin)));
  async function renderAt(sampleRate: number): Promise<[Float32Array, Float32Array]> {
    const frames = Math.round(duration * sampleRate);
    let input: [Float32Array, Float32Array] = [new Float32Array(frames), new Float32Array(frames)];
    if (installed[0].descriptor.kind === 'effect') {
      for (let i = 0; i < frames; i++) {
        const phase = 2 * Math.PI * 40 * duration * Math.expm1(Math.log(400) * i / (duration * sampleRate)) / Math.log(400);
        input[0][i] = input[1][i] = 0.25 * Math.sin(phase);
      }
    }
    for (const [index, item] of chain.entries()) {
      const plugin = installed[index];
      const params = { ...item.params, ...(index === 0 ? options.params : {}) };
      const events: WamEvent[] = [];
      for (const [id, value] of Object.entries(params)) {
        const def = plugin.descriptor.parameters.find((p) => p.id === id);
        if (!def || !Number.isFinite(value) || value < def.min || value > def.max) throw new Error(`Invalid plugin parameter ${id}.`);
        events.push({ frame: 0, type: 'wam-automation', data: { id, value, normalized: false } });
      }
      if (plugin.descriptor.kind === 'instrument') {
        if (index !== 0) throw new Error('Instrument plugin must be first in the lane.');
        events.push({ frame: 0, type: 'wam-midi', data: { bytes: [0x90, pitch, 100] } });
        events.push({ frame: Math.max(1, frames - 1), type: 'wam-midi', data: { bytes: [0x80, pitch, 0] } });
      }
      input = await renderPluginLane({ descriptor: plugin.descriptor, resources: plugin.resources, sampleRate, input, events, state: item.state ?? plugin.descriptor.state });
    }
    return input;
  }
  const input = await renderAt(rate);
  const oversampled = await renderAt(rate * 2);
  // Reuse the app's band-limited resampler for the 2x reference.
  const reference = resamplePitchPcm({ sampleRate: rate * 2, channels: oversampled }, 12).channels;
  let residualPower = 0, referencePower = 0;
  for (let channel = 0; channel < 2; channel++) for (let i = 0; i < input[channel].length; i++) {
    const expected = reference[channel][i] ?? 0;
    const difference = input[channel][i] - expected;
    residualPower += difference * difference;
    referencePower += expected * expected;
  }
  const pcm = { sampleRate: rate, channels: input };
  const analysis = analysePcm(pcm, { name: target });
  const images = renderSamplePngs(pcm, { specWidth: 768, specHeight: 384, waveWidth: 768, waveHeight: 192 });
  const outputDir = path.join(workspace, 'plugin-probes', randomUUID());
  await fs.mkdir(outputDir, { recursive: true });
  const waveform = path.join(outputDir, 'waveform.png'), spectrogram = path.join(outputDir, 'spectrogram.png');
  await Promise.all([fs.writeFile(waveform, images.waveform), fs.writeFile(spectrogram, images.spectrogram)]);
  return { target, chain: chain.map((item) => item.pin), waveform, spectrogram, bands: analysis.bands, peakDbfs: analysis.sound.peakDbfs, crestDb: analysis.sound.peakDbfs - analysis.sound.rmsDbfs, pitch: analysis.f0, aliasingEstimate: { method: '2x-oversampled-reference-residual-proxy', ratio: Math.sqrt(residualPower / Math.max(referencePower, 1e-30)) } };
}
