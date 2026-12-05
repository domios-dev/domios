import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { createServerApp } from '../server/app';
import { loadEntries } from '../src/domains/essence/cli.mjs';
import { WaveFile } from 'wavefile';
import { renderComposition } from '../src/domains/essence/server';
import { encodeWav24 } from '../src/domains/synth/core/render-notes';

let temp = '';
afterEach(async () => { if (temp) await fs.rm(temp, { recursive: true, force: true }); });
it('auditions every bundled recipe without silence or clipping and checks steady pitched sounds', async () => {
  temp = await fs.mkdtemp(path.join(os.tmpdir(), 'aus-essence-audio-'));
  const assetDir = process.env.AUS_ESSENCE_ASSETS;
  if (assetDir) await fs.cp(assetDir, path.join(temp, 'assets', 'genre-palettes'), { recursive: true });
  const { app } = await createServerApp({ workspaceDir: temp });
  const entries = loadEntries().filter((e: any) => e.kind === 'essence');
  expect(entries.length).toBeGreaterThanOrEqual(30);
  const selected = process.env.AUS_ESSENCE_FILTER ? entries.filter((entry: any) => entry.id.includes(process.env.AUS_ESSENCE_FILTER)) : entries;
  expect(selected.length).toBeGreaterThan(0);
  const issues: string[] = [];
  for (const entry of selected) {
    if (entry.recipe.type === 'sampler' && !assetDir) continue; // Run with AUS_ESSENCE_ASSETS for licensed-asset verification.
    const response = await app.request(`http://localhost/api/essences/${entry.id}/audition`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ duration: entry.recipe.composition ? 2 : entry.id === 'dune-rise' ? 4 : 1.5 }) });
    if (!response.ok) { issues.push(`${entry.id}: HTTP ${response.status} ${await response.text()}`); continue; }
    const result = await response.json();
    const wav = new WaveFile(Buffer.from(result.wav, 'base64'));
    if (!(wav.data as { samples: Uint8Array }).samples.length) issues.push(`${entry.id}: empty WAV`);
    if (!(result.metrics.peakDbfs > -70)) issues.push(`${entry.id}: silent peak ${result.metrics.peakDbfs}`);
    if (result.metrics.clipping.clipping) issues.push(`${entry.id}: clipping ${result.metrics.peakDbfs}`);
    if (entry.id === 'composition-timbre-motion' || entry.id === 'composition-voice-leading') {
      const fixed = structuredClone(entry);
      if (entry.id === 'composition-timbre-motion') fixed.recipe.composition.automation[0].expression = '500';
      else for (const note of fixed.recipe.composition.notes) delete note.pitchExpression;
      const [left, right] = await renderComposition(fixed, fixed.recipe.composition.root, 2, 48000);
      const reference = Buffer.from(encodeWav24(left, right, 48000));
      if (reference.equals(Buffer.from(result.wav, 'base64'))) issues.push(`${entry.id}: expression made no audible change`);
    }
    if (entry.recipe.type === 'effect') {
      const samples = wav.getSamples(false, Float64Array) as Float64Array | Float64Array[];
      const channel = Array.isArray(samples) ? samples[0] : samples;
      let tail = 0;
      for (let i = 24000; i < channel.length; i++) tail = Math.max(tail, Math.abs(channel[i]));
      if (tail < 1e-6) issues.push(`${entry.id}: effect tail is silent`);
    }
    if (entry.recipe.type === 'sampler' && entry.tags.includes('pitched')) {
      const pitch = result.metrics.pitch?.medianHz, expected = 440 * 2 ** ((entry.recipe.root - 69) / 12);
      if (!(pitch > expected * 0.94 && pitch < expected * 1.06)) issues.push(`${entry.id}: expected ${expected} Hz, got ${pitch}`);
    }
    if ((entry.recipe.type === 'native' && !entry.recipe.composition && !entry.tags.includes('percussion')) || (entry.recipe.plugin === 'essence-lab' && !entry.tags.includes('percussion') && !['shepard-gliss', 'pitch-drop-808'].includes(entry.id))) {
      const pitch = result.metrics.pitch?.medianHz;
      const expected = ['driven-bass', 'reese-bass', 'ring-mod'].includes(entry.id) ? 73.416 : 146.832;
      if (!(pitch > expected * 0.94 && pitch < expected * 1.06)) issues.push(`${entry.id}: expected ${expected} Hz, got ${pitch}`);
    }
  }
  expect(issues, issues.join('\n')).toEqual([]);
}, 120000);

