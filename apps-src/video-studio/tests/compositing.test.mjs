import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  DEFAULT_LAYER_TRANSFORM,
  evaluateClipCompositingAt,
  evaluateEasing,
  expandCompositingPreset,
  isDefaultLayerTransform,
  isValidCompositingProperty,
  normalizeLayerTransform,
  parseEasingSpec,
  rasterizeMasksAlpha,
  resolveBeatTimeSec,
} from '../src/shared/compositing-core.mjs';
import { startServer } from '../server/index.mjs';
import { runCli } from '../src/cli/vs-cli.mjs';

function makeSolidPng(outPath, hexColor, width = 360, height = 640) {
  execFileSync(
    'ffmpeg',
    [
      '-y',
      '-v',
      'error',
      '-threads',
      '2',
      '-f',
      'lavfi',
      '-i',
      `color=c=${hexColor}:s=${width}x${height}:d=0.1`,
      '-frames:v',
      '1',
      outPath,
    ],
    { stdio: 'pipe', windowsHide: true },
  );
}

function probeVideoJson(filePath) {
  const stdout = execFileSync(
    'ffprobe',
    ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', filePath],
    { encoding: 'utf8', windowsHide: true },
  );
  return JSON.parse(stdout);
}

function sampleVideoRgbFrame(filePath, timeSec, width, height) {
  const buf = execFileSync(
    'ffmpeg',
    [
      '-v',
      'error',
      '-threads',
      '2',
      '-ss',
      Number(timeSec).toFixed(3),
      '-i',
      filePath,
      '-frames:v',
      '1',
      '-f',
      'rawvideo',
      '-pix_fmt',
      'rgb24',
      'pipe:1',
    ],
    { windowsHide: true, maxBuffer: width * height * 4 + 65536 },
  );
  expect(buf.byteLength).toBe(width * height * 3);
  return buf;
}

function rgbAt(buf, width, x, y) {
  const idx = (y * width + x) * 3;
  return { r: buf[idx], g: buf[idx + 1], b: buf[idx + 2] };
}

describe('Generalized Layer Compositing — Pure Math Core', () => {
  it('provides accurate DEFAULT_LAYER_TRANSFORM and normalization', () => {
    expect(DEFAULT_LAYER_TRANSFORM).toEqual({
      position: { x: 0.5, y: 0.5 },
      scale: { x: 1, y: 1 },
      rotation: 0,
      anchor: { x: 0.5, y: 0.5 },
      crop: { top: 0, right: 0, bottom: 0, left: 0 },
      opacity: 1,
      blendMode: 'normal',
    });
    expect(isDefaultLayerTransform(DEFAULT_LAYER_TRANSFORM)).toBe(true);
    const norm = normalizeLayerTransform({
      position: { x: 0.25, y: 0.75 },
      scale: { x: 0.5, y: 0.8 },
      rotation: 30,
      opacity: 0.6,
      blendMode: 'screen',
    });
    expect(isDefaultLayerTransform(norm)).toBe(false);
    expect(norm.position).toEqual({ x: 0.25, y: 0.75 });
    expect(norm.scale).toEqual({ x: 0.5, y: 0.8 });
    expect(norm.rotation).toBe(30);
    expect(norm.opacity).toBe(0.6);
    expect(norm.blendMode).toBe('screen');
  });

  it('evaluates all easing curves (linear, ease, in, out, inout, bezier) deterministically', () => {
    for (const mode of ['linear', 'ease', 'in', 'out', 'inout']) {
      expect(evaluateEasing(0, mode)).toBe(0);
      expect(evaluateEasing(1, mode)).toBe(1);
    }
    expect(evaluateEasing(0.25, 'linear')).toBeCloseTo(0.25, 6);
    expect(evaluateEasing(0.3, 'in')).toBeLessThan(0.3);
    expect(evaluateEasing(0.3, 'out')).toBeGreaterThan(0.3);
    expect(evaluateEasing(0.5, 'inout')).toBeCloseTo(0.5, 4);
    expect(evaluateEasing(0.2, 'inout')).toBeLessThan(0.2);
    expect(evaluateEasing(0.8, 'inout')).toBeGreaterThan(0.8);

    const parsed = parseEasingSpec('bezier(0.2,0.8,0.2,1)');
    expect(parsed).toEqual({ easing: 'bezier', bezier: [0.2, 0.8, 0.2, 1] });
    const midBez = evaluateEasing(0.5, parsed.easing, parsed.bezier);
    expect(midBez).toBeGreaterThan(0.7);
    expect(midBez).toBeLessThan(1.0);
  });

  it('resolves seconds, frames, @beatN, and @barN with beatGrid BPM & offset', () => {
    const grid = { bpm: 120, fps: 24, offsetSec: 0.25, beatsPerBar: 4 };
    expect(resolveBeatTimeSec('1.5s', grid, 0, 24)).toBeCloseTo(1.5, 5);
    expect(resolveBeatTimeSec('36f', grid, 0, 24)).toBeCloseTo(1.5, 5);
    // 120 BPM => 0.5s/beat. Beat 1 = 0.25s, Beat 3 = 1.25s
    expect(resolveBeatTimeSec('@beat3', grid, 0, 24)).toBeCloseTo(1.25, 5);
    // Bar 5 => beat index 16 => 0.25 + 16 * 0.5 = 8.25s; with clipStartSec=2.0 => 6.25s
    expect(resolveBeatTimeSec('@bar5', grid, 2.0, 24)).toBeCloseTo(6.25, 5);
  });

  it('interpolates compositing keyframes cleanly via evaluateClipCompositingAt', () => {
    expect(isValidCompositingProperty('xf.pos.x')).toBe(true);
    expect(isValidCompositingProperty('mask.0.progress')).toBe(true);
    expect(isValidCompositingProperty('mask.2.feather')).toBe(true);
    expect(isValidCompositingProperty('invalid.prop')).toBe(false);

    const clip = {
      transform: { position: { x: 0.5, y: 0.5 }, scale: { x: 1, y: 1 }, opacity: 1 },
      masks: [{ id: 'm0', shape: 'linear_wipe', angle: 45, progress: 0, feather: 10, invert: false, expansion: 0, mode: 'add' }],
      compositingKeyframes: [
        { id: 'k1', property: 'xf.opacity', timeSec: 0, value: 0, easing: 'linear' },
        { id: 'k2', property: 'xf.opacity', timeSec: 2, value: 1, easing: 'linear' },
        { id: 'k3', property: 'mask.0.progress', timeSec: 0, value: 0, easing: 'inout' },
        { id: 'k4', property: 'mask.0.progress', timeSec: 2, value: 1, easing: 'linear' },
      ],
    };

    const atStart = evaluateClipCompositingAt(clip, 0);
    expect(atStart.transform.opacity).toBeCloseTo(0, 5);
    expect(atStart.masks[0].progress).toBeCloseTo(0, 5);

    const atMid = evaluateClipCompositingAt(clip, 1);
    expect(atMid.transform.opacity).toBeCloseTo(0.5, 5);
    expect(atMid.masks[0].progress).toBeCloseTo(0.5, 3);

    const atEnd = evaluateClipCompositingAt(clip, 3);
    expect(atEnd.transform.opacity).toBeCloseTo(1, 5);
    expect(atEnd.masks[0].progress).toBeCloseTo(1, 5);
  });

  it('rasterizes all 6 mask shapes + feather, invert, expansion, and add/subtract/intersect modes', () => {
    const W = 100;
    const H = 100;
    const at = (buf, x, y) => buf[y * W + x];

    // 1. rect
    const rectMask = { id: 'r', shape: 'rect', x: 0.5, y: 0.5, width: 0.4, height: 0.4, rotation: 0, feather: 0, invert: false, expansion: 0, mode: 'add' };
    const rectBuf = rasterizeMasksAlpha([rectMask], W, H);
    expect(at(rectBuf, 50, 50)).toBe(255);
    expect(at(rectBuf, 5, 5)).toBe(0);

    // feather produces intermediate smoothstep value near boundary (x=30 is left edge of [30,70])
    const rectFeathered = rasterizeMasksAlpha([{ ...rectMask, feather: 12 }], W, H);
    expect(at(rectFeathered, 30, 50)).toBeGreaterThan(80);
    expect(at(rectFeathered, 30, 50)).toBeLessThan(200);

    // invert flips center and exterior
    const rectInverted = rasterizeMasksAlpha([{ ...rectMask, invert: true }], W, H);
    expect(at(rectInverted, 50, 50)).toBe(0);
    expect(at(rectInverted, 5, 5)).toBe(255);

    // expansion grows mask outward by +10px (so x=25 is now inside!)
    const rectExpanded = rasterizeMasksAlpha([{ ...rectMask, expansion: 10 }], W, H);
    expect(at(rectBuf, 25, 50)).toBe(0);
    expect(at(rectExpanded, 25, 50)).toBe(255);

    // 2. ellipse
    const ellBuf = rasterizeMasksAlpha(
      [{ id: 'e', shape: 'ellipse', x: 0.5, y: 0.5, width: 0.5, height: 0.5, rotation: 0, feather: 0, invert: false, expansion: 0, mode: 'add' }],
      W,
      H,
    );
    expect(at(ellBuf, 50, 50)).toBe(255);
    expect(at(ellBuf, 26, 26)).toBe(0); // outside circle corner of bounding box

    // 3. polygon (triangle covering center)
    const polyBuf = rasterizeMasksAlpha(
      [
        {
          id: 'p',
          shape: 'polygon',
          points: [
            { x: 0.5, y: 0.1 },
            { x: 0.9, y: 0.9 },
            { x: 0.1, y: 0.9 },
          ],
          feather: 0,
          invert: false,
          expansion: 0,
          mode: 'add',
        },
      ],
      W,
      H,
    );
    expect(at(polyBuf, 50, 60)).toBe(255);
    expect(at(polyBuf, 10, 10)).toBe(0);

    // 4. bezier (closed smooth diamond/circle)
    const bezBuf = rasterizeMasksAlpha(
      [
        {
          id: 'b',
          shape: 'bezier',
          points: [
            { x: 0.5, y: 0.2, inX: 0.35, inY: 0.2, outX: 0.65, outY: 0.2 },
            { x: 0.8, y: 0.5, inX: 0.8, inY: 0.35, outX: 0.8, outY: 0.65 },
            { x: 0.5, y: 0.8, inX: 0.65, inY: 0.8, outX: 0.35, outY: 0.8 },
            { x: 0.2, y: 0.5, inX: 0.2, inY: 0.65, outX: 0.2, outY: 0.35 },
          ],
          feather: 0,
          invert: false,
          expansion: 0,
          mode: 'add',
        },
      ],
      W,
      H,
    );
    expect(at(bezBuf, 50, 50)).toBe(255);
    expect(at(bezBuf, 5, 5)).toBe(0);

    // 5. linear_wipe (45 deg)
    const wipe0 = rasterizeMasksAlpha([{ id: 'lw', shape: 'linear_wipe', angle: 45, progress: 0, feather: 10, invert: false, expansion: 0, mode: 'add' }], W, H);
    expect(at(wipe0, 10, 10)).toBe(0);
    expect(at(wipe0, 90, 90)).toBe(0);

    const wipeMid = rasterizeMasksAlpha([{ id: 'lw', shape: 'linear_wipe', angle: 45, progress: 0.5, feather: 8, invert: false, expansion: 0, mode: 'add' }], W, H);
    expect(at(wipeMid, 10, 10)).toBe(255);
    expect(at(wipeMid, 90, 90)).toBe(0);

    const wipe1 = rasterizeMasksAlpha([{ id: 'lw', shape: 'linear_wipe', angle: 45, progress: 1, feather: 10, invert: false, expansion: 0, mode: 'add' }], W, H);
    expect(at(wipe1, 10, 10)).toBe(255);
    expect(at(wipe1, 90, 90)).toBe(255);

    // 6. radial_wipe (progress=0.5 sweeps clockwise from 12 o'clock => right half visible, left half hidden)
    const radBuf = rasterizeMasksAlpha(
      [{ id: 'rw', shape: 'radial_wipe', centerX: 0.5, centerY: 0.5, startAngle: 0, progress: 0.5, feather: 0, invert: false, expansion: 0, mode: 'add' }],
      W,
      H,
    );
    expect(at(radBuf, 75, 50)).toBe(255);
    expect(at(radBuf, 25, 50)).toBe(0);

    // Mask composition modes: add, subtract, intersect
    const leftRect = { id: 'm1', shape: 'rect', x: 0.35, y: 0.5, width: 0.5, height: 0.5, rotation: 0, feather: 0, invert: false, expansion: 0, mode: 'add' };
    const rightRect = { id: 'm2', shape: 'rect', x: 0.65, y: 0.5, width: 0.5, height: 0.5, rotation: 0, feather: 0, invert: false, expansion: 0, mode: 'add' };

    const added = rasterizeMasksAlpha([leftRect, { ...rightRect, mode: 'add' }], W, H);
    expect(at(added, 20, 50)).toBe(255);
    expect(at(added, 50, 50)).toBe(255);
    expect(at(added, 80, 50)).toBe(255);

    const subtracted = rasterizeMasksAlpha([leftRect, { ...rightRect, mode: 'subtract' }], W, H);
    expect(at(subtracted, 20, 50)).toBe(255);
    expect(at(subtracted, 50, 50)).toBe(0); // overlapped region subtracted
    expect(at(subtracted, 80, 50)).toBe(0);

    const intersected = rasterizeMasksAlpha([leftRect, { ...rightRect, mode: 'intersect' }], W, H);
    expect(at(intersected, 20, 50)).toBe(0);
    expect(at(intersected, 50, 50)).toBe(255); // only overlap remains
    expect(at(intersected, 80, 50)).toBe(0);
  });

  it('expands all 4 compositing presets into concrete data', () => {
    const rev = expandCompositingPreset('reveal-diagonal', {
      angle: 45,
      feather: 14,
      beats: 3,
      beatGrid: { bpm: 120 },
    });
    expect(rev.masks).toHaveLength(1);
    expect(rev.masks[0].shape).toBe('linear_wipe');
    expect(rev.masks[0].feather).toBe(14);
    expect(rev.compositingKeyframes).toHaveLength(2);
    expect(rev.compositingKeyframes[0].timeSec).toBe(0);
    expect(rev.compositingKeyframes[1].timeSec).toBeCloseTo(1.5, 5);
    expect(rev.compositingKeyframes[0].easing).toBe('inout');

    const pip = expandCompositingPreset('pip', { corner: 'br', scale: 0.32, withRectMask: true });
    expect(pip.transform.scale).toEqual({ x: 0.32, y: 0.32 });
    expect(pip.transform.position.x).toBeGreaterThan(0.7);
    expect(pip.transform.position.y).toBeGreaterThan(0.7);
    expect(pip.masks).toHaveLength(1);

    const split2 = expandCompositingPreset('split-2up', { direction: 'tb' });
    expect(split2.clips).toHaveLength(2);
    expect(split2.clips[0].transform.position).toEqual({ x: 0.5, y: 0.25 });
    expect(split2.clips[1].transform.position).toEqual({ x: 0.5, y: 0.75 });
    expect(split2.clips[0].transform.crop.top + split2.clips[0].transform.crop.bottom).toBeCloseTo(0.5, 5);

    const split3 = expandCompositingPreset('split-3up', { direction: 'lr' });
    expect(split3.clips).toHaveLength(3);
    expect(split3.clips[0].transform.position.x).toBeCloseTo(1 / 6, 4);
    expect(split3.clips[1].transform.position.x).toBeCloseTo(0.5, 4);
    expect(split3.clips[2].transform.position.x).toBeCloseTo(5 / 6, 4);
  });
});

describe('Generalized Layer Compositing — Ops, Undo, CLI & Real 9:16 CPU FFmpeg Export', () => {
  let tmpRoot;
  let serverInfo;
  let baseUrl;
  let cliEnv;

  async function api(route, opts = {}) {
    const res = await fetch(`${baseUrl}${route}`, {
      method: opts.method || 'GET',
      headers: opts.json ? { 'Content-Type': 'application/json' } : opts.headers,
      body: opts.json ? JSON.stringify(opts.json) : opts.body,
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      // plain text
    }
    return { status: res.status, ok: res.ok, json, text };
  }

  async function execVs(args) {
    let out = '';
    let err = '';
    const code = await runCli(args, {
      env: cliEnv,
      stdout: (s) => {
        out += s;
      },
      stderr: (s) => {
        err += s;
      },
    });
    return { code, out, err };
  }

  beforeAll(async () => {
    tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'vs-compositing-'));
    serverInfo = await startServer({
      workspaceDir: tmpRoot,
      projectsDir: path.join(tmpRoot, 'projects'),
      port: 0,
    });
    baseUrl = serverInfo.origin;
    cliEnv = {
      ...process.env,
      DOMIOS_APP_URL: baseUrl,
      VIDEO_STUDIO_WORKSPACE_DIR: tmpRoot,
      VIDEO_STUDIO_CONTEXT_FILE: path.join(tmpRoot, '.vs-context.json'),
    };
  }, 30_000);

  afterAll(async () => {
    await serverInfo?.close();
    await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  });

  it('demotes stress-* / stress-5min projects to the bottom of project listing', async () => {
    await api('/api/projects', { method: 'POST', json: { slug: 'demo-real', title: 'Demo Real' } });
    await new Promise((r) => setTimeout(r, 20));
    await api('/api/projects', { method: 'POST', json: { slug: 'stress-5min', title: 'Stress Benchmark' } });
    await new Promise((r) => setTimeout(r, 20));
    await api('/api/projects', { method: 'POST', json: { slug: 'stress-heavy', title: 'Stress Heavy' } });

    const listRes = await api('/api/projects');
    expect(listRes.ok).toBe(true);
    const slugs = listRes.json.projects.map((p) => p.slug);
    expect(slugs[0]).toBe('demo-real');
    expect(slugs.slice(-2).every((s) => s.startsWith('stress-'))).toBe(true);
  });

  it('supports all 7 atomic compositing ops + exact Undo restoration', async () => {
    const slug = 'ops-comp-test';
    await api('/api/projects', { method: 'POST', json: { slug, title: 'Ops Compositing', aspectRatio: '9:16', fps: 24 } });

    // Add beatGrid and 3 clips
    const setup = await api(`/api/projects/${slug}/ops`, {
      method: 'POST',
      json: {
        actor: { kind: 'agent', name: 'tester' },
        ops: [
          { op: 'set_beat_grid', bpm: 120, fps: 24, offsetSec: 0, beats: [] },
          { op: 'add_clip', id: 'c1', trackId: 'trk_video_1', name: 'Clip 1', startSec: 0, durationSec: 4 },
          { op: 'add_clip', id: 'c2', trackId: 'trk_overlay_1', name: 'Clip 2', startSec: 0, durationSec: 4 },
          { op: 'add_clip', id: 'c3', trackId: 'trk_scene3d_1', name: 'Clip 3', startSec: 0, durationSec: 4 },
        ],
      },
    });
    expect(setup.ok).toBe(true);

    // 1. set_clip_transform + Undo
    const tfRes = await api(`/api/projects/${slug}/ops`, {
      method: 'POST',
      json: {
        actor: { kind: 'agent', name: 'tester' },
        ops: [
          {
            op: 'set_clip_transform',
            clipId: 'c1',
            transform: {
              position: { x: 0.3, y: 0.7 },
              scale: { x: 0.8, y: 0.6 },
              rotation: 15,
              crop: { top: 0.1, right: 0.05, bottom: 0.1, left: 0.05 },
              opacity: 0.75,
              blendMode: 'screen',
            },
          },
        ],
      },
    });
    expect(tfRes.ok).toBe(true);
    let c1 = tfRes.json.project.timeline.clips.find((c) => c.id === 'c1');
    expect(c1.transform.position).toEqual({ x: 0.3, y: 0.7 });
    expect(c1.transform.scale).toEqual({ x: 0.8, y: 0.6 });
    expect(c1.transform.rotation).toBe(15);
    expect(c1.transform.opacity).toBe(0.75);
    expect(c1.transform.blendMode).toBe('screen');

    const undoTf = await api(`/api/projects/${slug}/ops/${tfRes.json.entry.id}/undo`, {
      method: 'POST',
      json: { actor: { kind: 'agent', name: 'tester' } },
    });
    expect(undoTf.ok).toBe(true);
    c1 = undoTf.json.project.timeline.clips.find((c) => c.id === 'c1');
    expect(c1.transform.opacity).toBe(1);
    expect(c1.transform.position).toBeUndefined();

    // 2. add_clip_mask, update_clip_mask, set_clip_keyframe (@beat3), remove_clip_keyframe, remove_clip_mask + Undo
    const addM = await api(`/api/projects/${slug}/ops`, {
      method: 'POST',
      json: {
        actor: { kind: 'agent' },
        ops: [
          { op: 'add_clip_mask', clipId: 'c2', mask: { id: 'm0', shape: 'rect', x: 0.5, y: 0.5, width: 0.6, height: 0.6, feather: 8 } },
          { op: 'add_clip_mask', clipId: 'c2', mask: { id: 'm1', shape: 'linear_wipe', angle: 45, progress: 0.2, feather: 12 } },
        ],
      },
    });
    expect(addM.ok).toBe(true);
    expect(addM.json.project.timeline.clips.find((c) => c.id === 'c2').masks).toHaveLength(2);

    const updM = await api(`/api/projects/${slug}/ops`, {
      method: 'POST',
      json: {
        actor: { kind: 'agent' },
        ops: [{ op: 'update_clip_mask', clipId: 'c2', maskId: 'm1', patch: { feather: 20, invert: true } }],
      },
    });
    expect(updM.ok).toBe(true);
    expect(updM.json.project.timeline.clips.find((c) => c.id === 'c2').masks[1].feather).toBe(20);
    expect(updM.json.project.timeline.clips.find((c) => c.id === 'c2').masks[1].invert).toBe(true);

    const kfRes = await api(`/api/projects/${slug}/ops`, {
      method: 'POST',
      json: {
        actor: { kind: 'agent' },
        ops: [
          { op: 'set_clip_keyframe', clipId: 'c2', property: 'mask.0.width', time: '0s', value: 0.2, easing: 'linear' },
          { op: 'set_clip_keyframe', clipId: 'c2', property: 'mask.1.progress', time: '@beat3', value: 0.9, easing: 'inout' },
          { op: 'set_clip_keyframe', clipId: 'c2', property: 'xf.opacity', time: '1s', value: 0.5, easing: 'bezier', bezier: [0.2, 0.8, 0.2, 1] },
        ],
      },
    });
    expect(kfRes.ok).toBe(true);
    let c2 = kfRes.json.project.timeline.clips.find((c) => c.id === 'c2');
    const beatKf = c2.compositingKeyframes.find((k) => k.property === 'mask.1.progress');
    expect(beatKf.timeSec).toBeCloseTo(1.0, 4); // beat 3 @ 120 BPM = 1.0s
    expect(beatKf.beatRef).toBe('@beat3');

    // Removing mask #0 cleans up mask.0.* keyframes and shifts mask.1.* -> mask.0.*
    const rmMask = await api(`/api/projects/${slug}/ops`, {
      method: 'POST',
      json: {
        actor: { kind: 'agent' },
        ops: [{ op: 'remove_clip_mask', clipId: 'c2', index: 0 }],
      },
    });
    expect(rmMask.ok).toBe(true);
    c2 = rmMask.json.project.timeline.clips.find((c) => c.id === 'c2');
    expect(c2.masks).toHaveLength(1);
    expect(c2.masks[0].id).toBe('m1');
    expect(c2.compositingKeyframes.some((k) => k.property === 'mask.0.width')).toBe(false);
    expect(c2.compositingKeyframes.some((k) => k.property === 'mask.0.progress')).toBe(true);

    // Undo remove_clip_mask restores both masks and original keyframe property indices!
    const undoRmMask = await api(`/api/projects/${slug}/ops/${rmMask.json.entry.id}/undo`, {
      method: 'POST',
      json: { actor: { kind: 'agent' } },
    });
    expect(undoRmMask.ok).toBe(true);
    c2 = undoRmMask.json.project.timeline.clips.find((c) => c.id === 'c2');
    expect(c2.masks).toHaveLength(2);
    expect(c2.compositingKeyframes.some((k) => k.property === 'mask.1.progress')).toBe(true);

    // remove_clip_keyframe
    const rmKf = await api(`/api/projects/${slug}/ops`, {
      method: 'POST',
      json: {
        actor: { kind: 'agent' },
        ops: [{ op: 'remove_clip_keyframe', clipId: 'c2', property: 'xf.opacity', timeSec: 1 }],
      },
    });
    expect(rmKf.ok).toBe(true);
    expect(rmKf.json.project.timeline.clips.find((c) => c.id === 'c2').compositingKeyframes.some((k) => k.property === 'xf.opacity')).toBe(false);

    // 3. apply_compositing_preset (split-3up + Undo across all 3 clips!)
    const split3Res = await api(`/api/projects/${slug}/ops`, {
      method: 'POST',
      json: {
        actor: { kind: 'agent' },
        ops: [{ op: 'apply_compositing_preset', preset: 'split-3up', clipIds: ['c1', 'c2', 'c3'], options: { direction: 'lr' } }],
      },
    });
    expect(split3Res.ok).toBe(true);
    expect(split3Res.json.project.timeline.clips.find((c) => c.id === 'c1').transform.position.x).toBeCloseTo(1 / 6, 4);
    expect(split3Res.json.project.timeline.clips.find((c) => c.id === 'c3').transform.position.x).toBeCloseTo(5 / 6, 4);

    const undoSplit3 = await api(`/api/projects/${slug}/ops/${split3Res.json.entry.id}/undo`, {
      method: 'POST',
      json: { actor: { kind: 'agent' } },
    });
    expect(undoSplit3.ok).toBe(true);
    expect(undoSplit3.json.project.timeline.clips.find((c) => c.id === 'c1').transform.position).toBeUndefined();
    expect(undoSplit3.json.project.timeline.clips.find((c) => c.id === 'c3').transform.position).toBeUndefined();
  });

  it('supports vs CLI compositing subcommands, --dry-run (0 mutation), and --help', async () => {
    const slug = 'cli-comp-test';
    await api('/api/projects', { method: 'POST', json: { slug, title: 'CLI Compositing', aspectRatio: '9:16', fps: 24 } });
    await api(`/api/projects/${slug}/ops`, {
      method: 'POST',
      json: {
        actor: { kind: 'agent' },
        ops: [
          { op: 'set_beat_grid', bpm: 120, fps: 24, beats: [] },
          { op: 'add_clip', id: 'clipA', trackId: 'trk_video_1', name: 'Clip A', startSec: 0, durationSec: 3 },
          { op: 'add_clip', id: 'clipB', trackId: 'trk_overlay_1', name: 'Clip B', startSec: 0, durationSec: 3 },
        ],
      },
    });

    // --help on every new command
    for (const helpArgs of [
      ['clip', 'transform', '--help'],
      ['mask', 'add', '--help'],
      ['mask', 'rm', '--help'],
      ['key', 'set', '--help'],
      ['preset', 'apply', '--help'],
    ]) {
      const h = await execVs(helpArgs);
      expect(h.code).toBe(0);
      expect(h.out).toContain('Usage:');
    }

    const beforeProj = (await api(`/api/projects/${slug}`)).json;
    const revBefore = beforeProj.metadata.revision;

    // --dry-run causes ZERO mutation
    const dryRes = await execVs([
      '-p', slug, '--dry-run', '--json',
      'clip', 'transform', 'clipA', '--x', '0.25', '--y', '0.75', '--scale', '0.5,0.6', '--rot', '12', '--opacity', '0.8', '--blend', 'multiply',
    ]);
    expect(dryRes.code).toBe(0);
    const dryJson = JSON.parse(dryRes.out);
    expect(dryJson.dryRun).toBe(true);
    expect(dryJson.revision).toBe(revBefore);
    expect((await api(`/api/projects/${slug}`)).json.metadata.revision).toBe(revBefore);

    // Real vs clip transform (static)
    const tfStatic = await execVs([
      '-p', slug, '--json',
      'clip', 'transform', 'clipA', '--x', '0.4', '--y', '0.6', '--scale', '0.9,0.8', '--rot', '-10', '--crop', '0.05,0.1,0.05,0.1', '--opacity', '0.9', '--blend', 'screen',
    ]);
    expect(tfStatic.code).toBe(0);

    // Real vs clip transform with --at TIME (sets keyframes!)
    const tfKey = await execVs([
      '-p', slug, '--json',
      'clip', 'transform', 'clipA', '--opacity', '0.2', '--scale', '1.2', '--at', '@beat3', '--ease', 'inout',
    ]);
    expect(tfKey.code).toBe(0);

    // Real vs mask add (polygon + linear_wipe) & vs mask rm
    const mPoly = await execVs([
      '-p', slug, '--json',
      'mask', 'add', 'clipA', '--id', 'poly1', '--shape', 'polygon', '--points', '0.1,0.1;0.9,0.1;0.5,0.9', '--feather', '6', '--invert', '--mode', 'add',
    ]);
    expect(mPoly.code).toBe(0);

    const mRm = await execVs(['-p', slug, '--json', 'mask', 'rm', 'clipA', 'poly1']);
    expect(mRm.code).toBe(0);

    // Real vs key set with bezier easing
    const kSet = await execVs([
      '-p', slug, '--json',
      'key', 'set', 'clipB', 'xf.opacity', '0s=0', '@beat3=1', '--ease', 'bezier(0.2,0.8,0.2,1)',
    ]);
    expect(kSet.code).toBe(0);

    // Real vs preset apply (reveal-diagonal + split-2up --direction tb)
    const pRev = await execVs([
      '-p', slug, '--json',
      'preset', 'apply', 'reveal-diagonal', 'clipB', '--angle', '45', '--feather', '14', '--beats', '3',
    ]);
    expect(pRev.code).toBe(0);

    const pSplit = await execVs([
      '-p', slug, '--json',
      'preset', 'apply', 'split-2up', 'clipA', 'clipB', '--direction', 'tb',
    ]);
    expect(pSplit.code).toBe(0);

    const finalProj = (await api(`/api/projects/${slug}`)).json;
    const clipA = finalProj.timeline.clips.find((c) => c.id === 'clipA');
    const clipB = finalProj.timeline.clips.find((c) => c.id === 'clipB');
    expect(clipA.masks).toHaveLength(0); // poly1 was removed
    expect(clipA.transform.position).toEqual({ x: 0.5, y: 0.25 });
    expect(clipB.transform.position).toEqual({ x: 0.5, y: 0.75 });
    expect(clipB.masks).toHaveLength(1);
    expect(clipB.masks[0].shape).toBe('linear_wipe');
    expect(clipB.compositingKeyframes.some((k) => k.property === 'xf.opacity' && k.easing === 'bezier')).toBe(true);
  });

  it('exports real 9:16 360x640 CPU proxy MP4 with pixel-accurate clay-under-final diagonal wipe + 2-up vertical split', async () => {
    const slug = 'export-comp-9x16';
    await api('/api/projects', {
      method: 'POST',
      json: { slug, title: 'Compositing 9:16 Export', aspectRatio: '9:16', fps: 24 },
    });

    // Generate 4 tiny solid-color PNG fixtures (360x640) via CPU FFmpeg -threads 2
    const fixturesDir = path.join(tmpRoot, 'fixtures');
    await fsp.mkdir(fixturesDir, { recursive: true });
    const clayPng = path.join(fixturesDir, 'clay.png');
    const finalPng = path.join(fixturesDir, 'final.png');
    const redPng = path.join(fixturesDir, 'red.png');
    const greenPng = path.join(fixturesDir, 'green.png');

    makeSolidPng(clayPng, '0x808080', 360, 640);   // solid clay gray (128, 128, 128)
    makeSolidPng(finalPng, '0x1850e0', 360, 640);  // solid final blue (24, 80, 224)
    makeSolidPng(redPng, '0xdc2828', 360, 640);    // solid red (220, 40, 40)
    makeSolidPng(greenPng, '0x28c840', 360, 640);  // solid green (40, 200, 64)

    async function uploadImg(filePath, name) {
      const bytes = await fsp.readFile(filePath);
      const res = await api(`/api/projects/${slug}/media/upload`, {
        method: 'POST',
        headers: {
          'Content-Type': 'image/png',
          'x-filename': name,
          'x-media-kind': 'image',
        },
        body: bytes,
      });
      expect(res.ok).toBe(true);
      return res.json.asset.id;
    }

    const clayMediaId = await uploadImg(clayPng, 'clay.png');
    const finalMediaId = await uploadImg(finalPng, 'final.png');
    const redMediaId = await uploadImg(redPng, 'red.png');
    const greenMediaId = await uploadImg(greenPng, 'green.png');

    // Timeline layout (total 3.0s):
    //   [0.0s .. 2.0s]: V1 (trk_video_1, order=0) clay gray underneath
    //                   V2 (trk_scene3d_1, order=1) final blue with reveal-diagonal across 3 beats @ 120 BPM (0..1.5s)
    //   [2.0s .. 3.0s]: V1 red top + V2 green bottom via split-2up --direction tb
    const opsRes = await api(`/api/projects/${slug}/ops`, {
      method: 'POST',
      json: {
        actor: { kind: 'agent' },
        ops: [
          { op: 'set_beat_grid', bpm: 120, fps: 24, beats: [] },
          { op: 'add_clip', id: 'c_clay', trackId: 'trk_video_1', mediaId: clayMediaId, name: 'Clay Pass', startSec: 0, durationSec: 2.0 },
          { op: 'add_clip', id: 'c_final', trackId: 'trk_scene3d_1', mediaId: finalMediaId, name: 'Final Pass', startSec: 0, durationSec: 2.0 },
          {
            op: 'apply_compositing_preset',
            preset: 'reveal-diagonal',
            clipIds: ['c_final'],
            options: { angle: 45, feather: 14, beats: 3, startSec: 0 },
          },
          { op: 'add_clip', id: 'c_red', trackId: 'trk_video_1', mediaId: redMediaId, name: 'Split Top Red', startSec: 2.0, durationSec: 1.0 },
          { op: 'add_clip', id: 'c_green', trackId: 'trk_scene3d_1', mediaId: greenMediaId, name: 'Split Bottom Green', startSec: 2.0, durationSec: 1.0 },
          {
            op: 'apply_compositing_preset',
            preset: 'split-2up',
            clipIds: ['c_red', 'c_green'],
            options: { direction: 'tb' },
          },
        ],
      },
    });
    expect(opsRes.ok).toBe(true);

    // Export 360x640 9:16 CPU proxy @ 12fps (-threads 2, libx264 ultrafast)
    const expRes = await api(`/api/projects/${slug}/render/preview`, {
      method: 'POST',
      json: {
        width: 360,
        height: 640,
        fps: 12,
        startSec: 0,
        endSec: 3.0,
        wait: true,
      },
    });
    expect(expRes.ok).toBe(true);
    expect(expRes.json.status).toBe('completed');
    const mp4Path = expRes.json.job.absPath;
    expect(mp4Path).toBeTruthy();

    // Probe exported MP4 with ffprobe
    const probe = probeVideoJson(mp4Path);
    const vStream = probe.streams.find((s) => s.codec_type === 'video');
    expect(vStream).toBeTruthy();
    expect(vStream.width).toBe(360);
    expect(vStream.height).toBe(640);
    expect(vStream.codec_name).toBe('h264');
    expect(Number(probe.format.duration)).toBeGreaterThanOrEqual(2.8);

    // Sample actual RGB pixels across all 4 checkpoints!
    // 1. t=0.1s (early in 3-beat wipe): mostly clay gray (center & bottom-right are gray ~128,128,128)
    const fStart = sampleVideoRgbFrame(mp4Path, 0.08, 360, 640);
    const startCenter = rgbAt(fStart, 360, 180, 320);
    const startBR = rgbAt(fStart, 360, 320, 600);
    expect(Math.abs(startCenter.r - 128)).toBeLessThan(25);
    expect(Math.abs(startCenter.g - 128)).toBeLessThan(25);
    expect(Math.abs(startCenter.b - 128)).toBeLessThan(25);
    expect(Math.abs(startBR.r - startBR.b)).toBeLessThan(25);

    // 2. t=0.75s (mid-wipe, progress=0.5): top-left is FINAL BLUE, bottom-right is CLAY GRAY across 45deg diagonal!
    const fMid = sampleVideoRgbFrame(mp4Path, 0.75, 360, 640);
    const midTL = rgbAt(fMid, 360, 30, 30);
    const midBR = rgbAt(fMid, 360, 330, 610);
    expect(midTL.b).toBeGreaterThan(175);
    expect(midTL.r).toBeLessThan(70);
    expect(Math.abs(midBR.r - 128)).toBeLessThan(25);
    expect(Math.abs(midBR.g - 128)).toBeLessThan(25);
    expect(Math.abs(midBR.b - 128)).toBeLessThan(25);

    // 3. t=1.75s (after wipe finishes at 1.5s): BOTH top-left AND bottom-right are FINAL BLUE!
    const fEnd = sampleVideoRgbFrame(mp4Path, 1.75, 360, 640);
    const endTL = rgbAt(fEnd, 360, 30, 30);
    const endBR = rgbAt(fEnd, 360, 330, 610);
    expect(endTL.b).toBeGreaterThan(175);
    expect(endTL.r).toBeLessThan(70);
    expect(endBR.b).toBeGreaterThan(175);
    expect(endBR.r).toBeLessThan(70);

    // 4. t=2.5s (2-up vertical split): top half is RED, bottom half is GREEN!
    const fSplit = sampleVideoRgbFrame(mp4Path, 2.5, 360, 640);
    const splitTop = rgbAt(fSplit, 360, 180, 160);
    const splitBottom = rgbAt(fSplit, 360, 180, 480);
    expect(splitTop.r).toBeGreaterThan(175);
    expect(splitTop.g).toBeLessThan(80);
    expect(splitTop.b).toBeLessThan(80);
    expect(splitBottom.g).toBeGreaterThan(160);
    expect(splitBottom.r).toBeLessThan(80);
    expect(splitBottom.b).toBeLessThan(90);

    // 5. Inspect clip compositing evaluation API at t=0.75s
    const evalApi = await api(`/api/projects/${slug}/clips/c_final/compositing?t=0.75`);
    expect(evalApi.ok).toBe(true);
    expect(evalApi.json.evaluated.masks[0].progress).toBeCloseTo(0.5, 2);
  }, 60_000);

  it('exports rotated & blendMode=add composited layers accurately via CPU warper path', async () => {
    const slug = 'export-comp-blend-rot';
    await api('/api/projects', {
      method: 'POST',
      json: { slug, title: 'Blend & Rotation Compositing', aspectRatio: '1:1', fps: 24 },
    });

    const fixturesDir = path.join(tmpRoot, 'fixtures-blend');
    await fsp.mkdir(fixturesDir, { recursive: true });
    const basePng = path.join(fixturesDir, 'base_red.png');
    const topPng = path.join(fixturesDir, 'top_green.png');
    makeSolidPng(basePng, '0xc80000', 180, 180); // RGB(200, 0, 0)
    makeSolidPng(topPng, '0x00c800', 180, 180);  // RGB(0, 200, 0)

    const upload = async (filePath, name) => {
      const bytes = await fsp.readFile(filePath);
      const res = await api(`/api/projects/${slug}/media/upload`, {
        method: 'POST',
        headers: { 'Content-Type': 'image/png', 'x-filename': name, 'x-media-kind': 'image' },
        body: bytes,
      });
      expect(res.ok).toBe(true);
      return res.json.asset.id;
    };

    const baseId = await upload(basePng, 'base_red.png');
    const topId = await upload(topPng, 'top_green.png');

    const opsRes = await api(`/api/projects/${slug}/ops`, {
      method: 'POST',
      json: {
        actor: { kind: 'agent' },
        ops: [
          { op: 'add_clip', id: 'b1', trackId: 'trk_video_1', mediaId: baseId, name: 'Base Red', startSec: 0, durationSec: 1.0 },
          { op: 'add_clip', id: 't1', trackId: 'trk_overlay_1', mediaId: topId, name: 'Top Green Rotated', startSec: 0, durationSec: 1.0 },
          {
            op: 'set_clip_transform',
            clipId: 't1',
            transform: {
              position: { x: 0.5, y: 0.5 },
              scale: { x: 0.5, y: 0.5 },
              rotation: 45,
              blendMode: 'add',
            },
          },
        ],
      },
    });
    expect(opsRes.ok).toBe(true);

    const expRes = await api(`/api/projects/${slug}/render/preview`, {
      method: 'POST',
      json: { width: 180, height: 180, fps: 12, startSec: 0, endSec: 0.5, wait: true },
    });
    expect(expRes.ok).toBe(true);
    expect(expRes.json.status).toBe('completed');

    const frame = sampleVideoRgbFrame(expRes.json.job.absPath, 0.25, 180, 180);
    // Center (90,90): red(200,0,0) + green(0,200,0) in 'add' blend => YELLOW (~200,200,0)!
    const center = rgbAt(frame, 180, 90, 90);
    expect(center.r).toBeGreaterThan(165);
    expect(center.g).toBeGreaterThan(165);
    expect(center.b).toBeLessThan(60);

    // Outer corner (10,10): outside rotated 50% diamond => pure base RED (~200,0,0)!
    const corner = rgbAt(frame, 180, 10, 10);
    expect(corner.r).toBeGreaterThan(165);
    expect(corner.g).toBeLessThan(40);
    expect(corner.b).toBeLessThan(40);
  }, 60_000);
});
