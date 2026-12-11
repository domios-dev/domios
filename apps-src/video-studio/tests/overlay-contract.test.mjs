import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startServer } from '../server/index.mjs';
import { probeMediaFile, runCommandCapture } from '../server/media.mjs';
import {
  ALLOWED_OVERLAY_FONTS,
  validateOverlayManifestAndParams,
  validateOverlayParamValue,
} from '../server/projects.mjs';
import { runCli } from '../src/cli/vs-cli.mjs';

describe('HTML Overlay Layer Contract, Starters, Ops & Alpha Export', () => {
  let tempRoot;
  let srv;
  let contextFile;
  let sampleVideoPath;
  let sampleSrtPath;

  async function invokeCli(args, extraEnv = {}) {
    let stdout = '';
    let stderr = '';
    const code = await runCli(args, {
      stdout: (s) => {
        stdout += s;
      },
      stderr: (s) => {
        stderr += s;
      },
      env: {
        ...process.env,
        DOMIOS_APP_URL: srv.origin,
        VIDEO_STUDIO_WORKSPACE_DIR: tempRoot,
        VIDEO_STUDIO_CONTEXT_FILE: contextFile,
        DOMIOS_AGENT_NAME: 'overlay-test-agent',
        ...extraEnv,
      },
    });
    return { code, stdout, stderr };
  }

  beforeAll(async () => {
    tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'vs-overlay-test-'));
    contextFile = path.join(tempRoot, '.vs-context.json');
    await fsp.mkdir(path.join(tempRoot, 'fixtures'), { recursive: true });

    sampleVideoPath = path.join(tempRoot, 'fixtures', 'plate-320x180.mp4');
    const vidRes = await runCommandCapture('ffmpeg', [
      '-y',
      '-v',
      'error',
      '-threads',
      '2',
      '-f',
      'lavfi',
      '-i',
      'color=c=0x1e3a5f:s=320x180:r=24:d=0.5',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:sample_rate=48000:duration=0.5',
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-b:a',
      '64k',
      sampleVideoPath,
    ]);
    if (vidRes.exitCode !== 0) {
      throw new Error(`ffmpeg fixture plate failed: ${vidRes.stderr}`);
    }

    sampleSrtPath = path.join(tempRoot, 'fixtures', 'sample.srt');
    await fsp.writeFile(
      sampleSrtPath,
      [
        '1',
        '00:00:00,000 --> 00:00:00,500',
        'Hello deterministic alpha overlay',
        '',
        '2',
        '00:00:00,500 --> 00:00:01,500',
        'Second line for retime check',
        '',
      ].join('\n'),
      'utf8',
    );

    srv = await startServer({
      host: '127.0.0.1',
      port: 0,
      workspaceDir: tempRoot,
      projectsDir: path.join(tempRoot, 'projects'),
      keepaliveMs: 5000,
    });
  }, 60_000);

  afterAll(async () => {
    if (srv) await srv.close();
    if (tempRoot) await fsp.rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  });

  it('validates overlay param schemas strictly (valid types, ranges, enums, allowed fonts, safe areas)', () => {
    const manifest = {
      schema: 'video-studio.overlay/1',
      id: 'unit-overlay',
      name: 'Unit Overlay',
      kind: 'caption',
      entry: 'overlay.html',
      params: [
        { key: 'title', label: 'Title', type: 'text', default: 'Hello' },
        { key: 'color', label: 'Color', type: 'color', default: '#ffffff' },
        { key: 'fontSize', label: 'Font Size', type: 'number', default: 36, min: 16, max: 96 },
        {
          key: 'animation',
          label: 'Animation',
          type: 'enum',
          default: 'fade',
          options: [
            { value: 'none', label: 'None' },
            { value: 'fade', label: 'Fade' },
          ],
        },
        { key: 'shadow', label: 'Shadow', type: 'bool', default: true },
        { key: 'font', label: 'Font', type: 'font', default: 'Inter', allowedFonts: [...ALLOWED_OVERLAY_FONTS] },
        { key: 'position', label: 'Position', type: 'position', default: 'bottom-center' },
        { key: 'inDuration', label: 'In Duration', type: 'duration', default: 0.3, min: 0, max: 2 },
      ],
    };

    const okRes = validateOverlayManifestAndParams(manifest, {
      fontSize: 48,
      font: 'JetBrains Mono',
      position: { x: 0.5, y: 0.85 },
      inDuration: 0.5,
    });
    expect(okRes.valid).toBe(true);
    expect(okRes.errors).toEqual([]);

    // Invalid range
    expect(validateOverlayParamValue(manifest.params[2], 140).ok).toBe(false);
    // Invalid type
    expect(validateOverlayParamValue(manifest.params[4], 'true').ok).toBe(false);
    // Invalid enum
    expect(validateOverlayParamValue(manifest.params[3], 'bounce').ok).toBe(false);
    // Disallowed external font URL & non-whitelisted font
    expect(
      validateOverlayParamValue(manifest.params[5], 'https://fonts.googleapis.com/css2?family=Inter').ok,
    ).toBe(false);
    expect(validateOverlayParamValue(manifest.params[5], 'Comic Sans MS').ok).toBe(false);
    // Safe-area violations (16:9 bottom edge and 9:16 top/right edge)
    expect(validateOverlayParamValue(manifest.params[6], { x: 0.5, y: 0.99 }, { aspect: '16:9' }).ok).toBe(false);
    expect(validateOverlayParamValue(manifest.params[6], { x: 0.95, y: 0.5 }, { aspect: '9:16' }).ok).toBe(false);
    expect(validateOverlayParamValue(manifest.params[6], 'edge-invalid').ok).toBe(false);

    // Unknown param key fails manifest validation
    const unknownRes = validateOverlayManifestAndParams(manifest, { bogusParam: 123 });
    expect(unknownRes.valid).toBe(false);
    expect(unknownRes.errors.join(' ')).toContain('bogusParam');
  });

  it('applies set_overlay_param with owner attribution, plain-English Changes entry, and Undo restore', async () => {
    const createProj = await fetch(`${srv.origin}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ slug: 'ov-ops', title: 'Overlay Ops Test', fps: 24, aspectRatio: '16:9' }),
    });
    expect(createProj.status).toBe(201);

    // Fork starter into project
    const forkRes = await fetch(`${srv.origin}/api/projects/ov-ops/overlays/create`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'hero-cap', starter: 'clean-bottom-caption', name: 'Hero Caption' }),
    });
    expect(forkRes.status).toBe(201);
    const forked = await forkRes.json();
    expect(forked.overlayDir).toBe('overlays/hero-cap');

    // Add overlay clip
    const addRes = await fetch(`${srv.origin}/api/projects/ov-ops/ops`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        actor: { kind: 'agent', name: 'builder' },
        ops: [
          {
            op: 'add_overlay',
            clipId: 'clip_hero_cap',
            overlayId: 'hero-cap',
            overlayDir: forked.overlayDir,
            manifest: forked.manifest,
            name: 'Hero Caption',
            startSec: 0,
            durationSec: 4,
          },
        ],
      }),
    });
    expect(addRes.status).toBe(200);

    // Reject out-of-range param
    const badRes = await fetch(`${srv.origin}/api/projects/ov-ops/ops`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        actor: { kind: 'owner', name: 'Producer' },
        ops: [{ op: 'set_overlay_param', clipId: 'clip_hero_cap', key: 'fontSize', value: 250 }],
      }),
    });
    expect(badRes.status).toBe(400);
    const badJson = await badRes.json();
    expect(badJson.code).toBe('overlay_param_invalid');

    // Apply valid set_overlay_param as owner
    const setRes = await fetch(`${srv.origin}/api/projects/ov-ops/ops`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        actor: { kind: 'owner', name: 'Producer' },
        ops: [{ op: 'set_overlay_param', clipId: 'clip_hero_cap', key: 'fontSize', value: 52 }],
      }),
    });
    expect(setRes.status).toBe(200);
    const setJson = await setRes.json();
    expect(setJson.entry.actor.kind).toBe('owner');
    expect(setJson.entry.actor.name).toBe('Producer');
    expect(setJson.entry.summary).toBe('Set Font size to 52 on Hero Caption');
    const updatedClip = setJson.project.timeline.clips.find((c) => c.id === 'clip_hero_cap');
    expect(updatedClip.overlay.params.fontSize).toBe(52);
    expect(updatedClip.updatedBy.kind).toBe('owner');

    // Undo restores prior param value (36)
    const undoRes = await fetch(`${srv.origin}/api/projects/ov-ops/ops/${setJson.entry.id}/undo`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ actor: { kind: 'owner', name: 'Producer' } }),
    });
    expect(undoRes.status).toBe(200);
    const undoJson = await undoRes.json();
    const restoredClip = undoJson.project.timeline.clips.find((c) => c.id === 'clip_hero_cap');
    expect(restoredClip.overlay.params.fontSize).toBe(36);
  });

  it('validates all 3 bundled starters (deterministic + zero-network + safe areas) and exports <=320x180 alpha overlay with zero libass', async () => {
    const exporterDir = path.resolve(process.cwd(), 'server', 'exporter');
    const modulePaths = (await fsp.readdir(exporterDir, { recursive: true }))
      .filter((name) => name.endsWith('.mjs'))
      .map((name) => path.join(exporterDir, name));
    expect(modulePaths.length).toBeGreaterThan(0);
    const exporterPaths = [path.resolve(process.cwd(), 'server', 'exporter.mjs'), ...modulePaths];
    for (const exporterPath of exporterPaths) {
      const exporterSource = await fsp.readFile(exporterPath, 'utf8');
      expect(exporterSource).not.toMatch(/libass/i);
      expect(exporterSource).not.toMatch(/subtitles\s*=/i);
      expect(exporterSource).not.toMatch(/buildSubtitleForceStyle/);
    }

    // List bundled starters
    const startersRes = await fetch(`${srv.origin}/api/overlays/starters`);
    expect(startersRes.status).toBe(200);
    const startersJson = await startersRes.json();
    const starterIds = startersJson.starters.map((s) => s.id).sort();
    expect(starterIds).toEqual(['clean-bottom-caption', 'karaoke-word-highlight', 'title-lower-third']);

    // Create project via CLI
    expect((await invokeCli(['projects', 'new', 'ov-export', '--title', 'Overlay Export', '--fps', '24', '--json'])).code).toBe(0);
    expect((await invokeCli(['projects', 'use', 'ov-export', '--json'])).code).toBe(0);

    // Exercise vs captions import | edit | retime
    const impCap = await invokeCli(['captions', 'import', sampleSrtPath, '--json']);
    expect(impCap.code).toBe(0);
    const editCap = await invokeCli(['captions', 'edit', 'cue_1', '--text', 'Alpha overlay active', '--json']);
    expect(editCap.code).toBe(0);
    const retimeCap = await invokeCli(['captions', 'retime', 'cue_2', '--shift', '0.25', '--json']);
    expect(retimeCap.code).toBe(0);

    // Fork and validate all 3 starters sequentially via CLI & API
    for (const starterId of starterIds) {
      const forkedId = `fork-${starterId}`;
      const cr = await invokeCli(['overlay', 'create', forkedId, '--starter', starterId, '--json']);
      expect(cr.code).toBe(0);

      const val = await invokeCli(['overlay', 'validate', forkedId, '--json']);
      expect(val.code).toBe(0);
      const valJson = JSON.parse(val.stdout);
      expect(valJson.valid).toBe(true);
      expect(valJson.checks.schema).toBe(true);
      expect(valJson.checks.noExternalUrls).toBe(true);
      expect(valJson.checks.deterministic).toBe(true);
      expect(valJson.checks.zeroNetwork).toBe(true);
      for (const fmt of ['16:9', '9:16', '4:5', '1:1', 'Threads']) {
        expect(valJson.checks.safeAreas[fmt]?.ok).toBe(true);
      }
    }

    // Verify external font URL in overlay.html is rejected
    const badOvDir = path.join(tempRoot, 'projects', 'ov-export', 'overlays', 'bad-ext');
    await fsp.mkdir(badOvDir, { recursive: true });
    await fsp.copyFile(
      path.join(tempRoot, 'projects', 'ov-export', 'overlays', 'fork-clean-bottom-caption', 'overlay.json'),
      path.join(badOvDir, 'overlay.json'),
    );
    await fsp.writeFile(
      path.join(badOvDir, 'overlay.html'),
      `<!doctype html><html><head><link rel="stylesheet" href="https://example.invalid/font.css"></head><body><script>window.render = function(){};</script></body></html>`,
      'utf8',
    );
    const badValRes = await fetch(`${srv.origin}/api/projects/ov-export/overlays/validate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ overlayId: 'bad-ext', formats: ['16:9'] }),
    });
    expect(badValRes.status).toBe(200);
    const badValJson = await badValRes.json();
    expect(badValJson.valid).toBe(false);
    expect(badValJson.checks.noExternalUrls).toBe(false);

    // Add video plate + karaoke overlay clip via CLI, inspect params, set accent color, then export 320x180 proxy!
    const addVid = await invokeCli([
      'clip',
      'add',
      '--id',
      'clip_plate',
      '--track',
      'trk_video_1',
      '--file',
      sampleVideoPath,
      '--start',
      '0',
      '--duration',
      '0.5',
      '--json',
    ]);
    expect(addVid.code).toBe(0);

    const addOv = await invokeCli([
      'overlay',
      'add',
      'fork-karaoke-word-highlight',
      '--clip',
      'clip_ov_karaoke',
      '--start',
      '0',
      '--duration',
      '0.5',
      '--json',
    ]);
    expect(addOv.code).toBe(0);

    const paramsRes = await invokeCli(['overlay', 'params', 'clip_ov_karaoke', '--json']);
    expect(paramsRes.code).toBe(0);
    expect(JSON.parse(paramsRes.stdout).overlayId).toBe('fork-karaoke-word-highlight');

    const setAccent = await invokeCli([
      'overlay',
      'set',
      'clip_ov_karaoke',
      '--key',
      'accentColor',
      '--value',
      '#22d3ee',
      '--json',
    ]);
    expect(setAccent.code).toBe(0);

    // Trigger tiny 320x180 0.5s proxy export (12 frames @ 24fps, -threads 2, libx264 ultrafast)
    const expRes = await fetch(`${srv.origin}/api/projects/ov-export/exports`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        preset: 'preview_540p',
        width: 320,
        height: 180,
        fps: 24,
        startSec: 0,
        endSec: 0.5,
      }),
    });
    expect(expRes.status).toBe(202);
    const { jobId } = await expRes.json();

    let finalJob = null;
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      const poll = await (await fetch(`${srv.origin}/api/exports/${jobId}`)).json();
      if (poll.status === 'completed' || poll.status === 'failed') {
        finalJob = poll;
        break;
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    expect(finalJob?.status).toBe('completed');
    expect(finalJob.logs.join('\n')).toContain('Capturing 1 HTML overlay clip(s) with alpha via Playwright');

    const videoOut = finalJob.outputs.find((o) => o.kind === 'video');
    expect(videoOut).toBeDefined();
    const mp4Abs = path.join(tempRoot, 'projects', 'ov-export', videoOut.relPath);
    const probed = await probeMediaFile(mp4Abs, 'ov_proxy');
    const vStream = probed.raw.streams.find((s) => s.codec_type === 'video');
    expect(vStream.codec_name).toBe('h264');
    expect(vStream.width).toBe(320);
    expect(vStream.height).toBe(180);
  }, 90_000);
});
