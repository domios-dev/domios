import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startServer } from '../server/index.mjs';
import { getActiveBrowserCount } from '../server/capture.mjs';
import { runCommandCapture } from '../server/media.mjs';
import { runCli } from '../src/cli/vs-cli.mjs';

function assertValidPng(buf) {
  expect(buf.length).toBeGreaterThan(24);
  expect(buf[0]).toBe(0x89);
  expect(buf[1]).toBe(0x50);
  expect(buf[2]).toBe(0x4e);
  expect(buf[3]).toBe(0x47);
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
  };
}

describe('1.24 Wave 2a Non-TF Backend & CLI Features (Resource-Safe Images/Proxy Only)', () => {
  let tempRoot;
  let srv;
  let contextFile;
  let samplePngA;
  let samplePngB;
  let samplePngInbox;

  async function invokeCli(args, { stdinText, extraEnv = {} } = {}) {
    let out = '';
    let err = '';
    const code = await runCli(args, {
      stdout: (s) => {
        out += s;
      },
      stderr: (s) => {
        err += s;
      },
      stdinText,
      env: {
        ...process.env,
        DOMIOS_APP_URL: srv.origin,
        VIDEO_STUDIO_WORKSPACE_DIR: tempRoot,
        VIDEO_STUDIO_CONTEXT_FILE: contextFile,
        DOMIOS_AGENT_NAME: 'test-editor-agent',
        ...extraEnv,
      },
    });
    return { code, stdout: out, stderr: err };
  }

  async function makeTinyPng(outPath, color = '0x2563eb', size = '160x90') {
    const res = await runCommandCapture('ffmpeg', [
      '-y',
      '-v',
      'error',
      '-threads',
      '2',
      '-f',
      'lavfi',
      '-i',
      `color=c=${color}:s=${size}:d=0.1`,
      '-frames:v',
      '1',
      outPath,
    ]);
    if (res.exitCode !== 0) {
      throw new Error(`Failed to synthesize tiny PNG ${outPath}: ${res.stderr}`);
    }
  }

  beforeAll(async () => {
    tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'vs-124-non-tf-'));
    contextFile = path.join(tempRoot, '.vs-context.json');
    await fsp.mkdir(path.join(tempRoot, 'fixtures'), { recursive: true });
    await fsp.mkdir(path.join(tempRoot, 'inbox'), { recursive: true });

    samplePngA = path.join(tempRoot, 'fixtures', 'plate-a.png');
    samplePngB = path.join(tempRoot, 'fixtures', 'plate-b.png');
    samplePngInbox = path.join(tempRoot, 'inbox', 'drop-card.png');

    await makeTinyPng(samplePngA, '0x1d4ed8', '160x90');
    await makeTinyPng(samplePngB, '0x059669', '160x90');
    await makeTinyPng(samplePngInbox, '0xd97706', '160x90');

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

  // ==========================================================================
  // 1. Unified Between-Lanes Effect Regions + vs effect + owner undo
  // ==========================================================================
  it('supports unified EffectRegionSchema (reveal, blend, pip), set_effect_param validation, owner attribution & undo, and legacy aliases', async () => {
    expect((await invokeCli(['projects', 'new', 'fx-demo', '--title', 'FX Demo', '--fps', '30', '--json'])).code).toBe(0);
    expect((await invokeCli(['projects', 'use', 'fx-demo', '--json'])).code).toBe(0);

    // Add lower clip on V1 and upper clip on V2
    expect(
      (await invokeCli(['clip', 'add', '--id', 'c_v1', '--track', 'trk_video_1', '--name', 'Base Plate', '--start', '0', '--duration', '5', '--json'])).code,
    ).toBe(0);
    expect(
      (await invokeCli(['clip', 'add', '--id', 'c_v2', '--track', 'trk_overlay_1', '--name', 'Upper Plate', '--start', '0', '--duration', '5', '--json'])).code,
    ).toBe(0);

    // Subcommand --help works for vs effect
    const fxHelp = await invokeCli(['effect', 'add', '--help']);
    expect(fxHelp.code).toBe(0);
    expect(fxHelp.stdout).toContain('Usage: vs effect add');

    // 1. vs effect add --kind reveal
    const addReveal = await invokeCli([
      'effect', 'add', '--id', 'eff_rev_1', '--kind', 'reveal',
      '--upper', 'c_v2', '--lower', 'c_v1', '--duration', '1.2', '--direction', 'se', '--json',
    ]);
    expect(addReveal.code).toBe(0);
    const revJson = JSON.parse(addReveal.stdout);
    expect(revJson.ok).toBe(true);
    expect(revJson.entry.summary).toBe('Added Diagonal reveal (1.2s) between V2 and V1');

    // 2. vs effect add --kind blend
    const addBlend = await invokeCli([
      'effect', 'add', '--id', 'eff_bl_1', '--kind', 'blend',
      '--upper', 'c_v2', '--lower', 'c_v1', '--mode', 'screen', '--duration', '0.6', '--json',
    ]);
    expect(addBlend.code).toBe(0);

    // 3. vs effect add --kind pip
    const addPip = await invokeCli([
      'effect', 'add', '--id', 'eff_pip_1', '--kind', 'pip',
      '--upper', 'c_v2', '--lower', 'c_v1', '--corner', 'tr', '--size', '33', '--json',
    ]);
    expect(addPip.code).toBe(0);

    // 4. vs effect ls lists all 3 unified effect regions
    const lsRes = await invokeCli(['effect', 'ls', '--json']);
    expect(lsRes.code).toBe(0);
    const lsJson = JSON.parse(lsRes.stdout);
    expect(lsJson.effectRegions.map((r) => r.id)).toEqual(['eff_rev_1', 'eff_bl_1', 'eff_pip_1']);
    const revRegion = lsJson.effectRegions.find((r) => r.id === 'eff_rev_1');
    expect(Array.isArray(revRegion.declaredParams)).toBe(true);
    expect(revRegion.declaredParams.some((p) => p.key === 'direction' && p.type === 'enum')).toBe(true);

    // Verify backwards-compat syncing on upperClip (blendMode, blendRegion, reveal, transform)
    const projState = await (await fetch(`${srv.origin}/api/projects/fx-demo`)).json();
    const upperClip = projState.timeline.clips.find((c) => c.id === 'c_v2');
    expect(upperClip.blendMode).toBe('screen');
    expect(upperClip.reveal?.enabled).toBe(true);
    expect(upperClip.reveal?.direction).toBe('se');
    expect(upperClip.transform?.scaleX).toBe(0.33);
    expect(projState.blendRegions.some((b) => b.id === 'eff_bl_1')).toBe(true);

    // 5. set_effect_param rejects invalid enum value using validateOverlayParamValue
    const badParam = await invokeCli([
      'effect', 'set', 'eff_rev_1', '--key', 'direction', '--value', 'north', '--actor-kind', 'owner', '--json',
    ]);
    expect(badParam.code).toBe(1);
    expect(JSON.parse(badParam.stdout).error).toMatch(/not in allowed options/i);

    // 6. set_effect_param with owner attribution + plain-English summary + owner Undo
    const setOwner = await invokeCli([
      'effect', 'set', 'eff_rev_1', '--key', 'direction', '--value', 'sw',
      '--actor-kind', 'owner', '--actor-name', 'OwnerReview', '--json',
    ]);
    expect(setOwner.code).toBe(0);
    const setOwnerJson = JSON.parse(setOwner.stdout);
    expect(setOwnerJson.entry.actor.kind).toBe('owner');
    expect(setOwnerJson.entry.summary).toMatch(/Set Direction to sw on/i);

    const afterSet = await (await fetch(`${srv.origin}/api/projects/fx-demo`)).json();
    expect(afterSet.timeline.effectRegions.find((r) => r.id === 'eff_rev_1').params.direction).toBe('sw');
    expect(afterSet.timeline.clips.find((c) => c.id === 'c_v2').reveal.direction).toBe('sw');

    // Owner undo restores direction back to 'se'
    const undoOwner = await invokeCli(['undo', '--actor-kind', 'owner', '--json']);
    expect(undoOwner.code).toBe(0);
    const afterUndo = await (await fetch(`${srv.origin}/api/projects/fx-demo`)).json();
    expect(afterUndo.timeline.effectRegions.find((r) => r.id === 'eff_rev_1').params.direction).toBe('se');
    expect(afterUndo.timeline.clips.find((c) => c.id === 'c_v2').reveal.direction).toBe('se');

    // 7. vs effect rm removes the region
    const rmFx = await invokeCli(['effect', 'rm', 'eff_pip_1', '--json']);
    expect(rmFx.code).toBe(0);
    const afterRm = await (await fetch(`${srv.origin}/api/projects/fx-demo`)).json();
    expect(afterRm.timeline.effectRegions.some((r) => r.id === 'eff_pip_1')).toBe(false);

    // 8. Legacy aliases (vs clip pip, vs blend set, vs finish --reveal) still work and sync effectRegions
    expect((await invokeCli(['clip', 'pip', 'c_v2', '--corner', 'bl', '--size', '25', '--json'])).code).toBe(0);
    expect((await invokeCli(['blend', 'set', 'c_v2', '--mode', 'multiply', '--lower', 'c_v1', '--duration', '0.8', '--json'])).code).toBe(0);
    expect((await invokeCli(['finish', '--reveal', '6-30', '--clip', 'c_v2', '--json'])).code).toBe(0);
    const afterAliases = await (await fetch(`${srv.origin}/api/projects/fx-demo`)).json();
    const kinds = new Set(afterAliases.timeline.effectRegions.map((r) => r.kind));
    expect(kinds.has('pip')).toBe(true);
    expect(kinds.has('blend')).toBe(true);
    expect(kinds.has('reveal')).toBe(true);
  });

  // ==========================================================================
  // 2. First-Class Library Renders vs Previews + GET /api/renders
  // ==========================================================================
  it('separates Library Renders (final exports only) from Previews with rich metadata and cross-project GET /api/renders filters', async () => {
    expect((await invokeCli(['projects', 'new', 'renders-a', '--title', 'Project Alpha', '--fps', '24', '--json'])).code).toBe(0);
    expect((await invokeCli(['projects', 'new', 'renders-b', '--title', 'Project Beta', '--fps', '30', '--json'])).code).toBe(0);
    expect((await invokeCli(['projects', 'use', 'renders-a', '--json'])).code).toBe(0);
    expect((await invokeCli(['lock-music', '--track', 'theme.wav', '--start-s', '0', '--drop-frame', '24', '--json'])).code).toBe(0);

    const rendersDirA = path.join(tempRoot, 'projects', 'renders-a', 'renders');
    const rendersDirB = path.join(tempRoot, 'projects', 'renders-b', 'renders');
    await fsp.mkdir(rendersDirA, { recursive: true });
    await fsp.mkdir(rendersDirB, { recursive: true });

    // Seed lightweight image artifacts (zero video encodes!) + jobs.json metadata
    const fileYtA = 'renders-a-16x9-master-111111.png';
    const fileFeedA = 'renders-a-4x5-feed-222222.png';
    const filePrevA = 'renders-a-preview-540p-333333.png';
    const fileRoughA = 'renders-a-rough-cut-444444.png';
    const fileYtB = 'renders-b-16x9-master-555555.png';

    await fsp.copyFile(samplePngA, path.join(rendersDirA, fileYtA));
    await fsp.copyFile(samplePngB, path.join(rendersDirA, fileFeedA));
    await fsp.copyFile(samplePngA, path.join(rendersDirA, filePrevA));
    await fsp.copyFile(samplePngB, path.join(rendersDirA, fileRoughA));
    await fsp.copyFile(samplePngA, path.join(rendersDirB, fileYtB));

    const statYtA = await fsp.stat(path.join(rendersDirA, fileYtA));
    const statFeedA = await fsp.stat(path.join(rendersDirA, fileFeedA));
    const statPrevA = await fsp.stat(path.join(rendersDirA, filePrevA));
    const statRoughA = await fsp.stat(path.join(rendersDirA, fileRoughA));
    const statYtB = await fsp.stat(path.join(rendersDirB, fileYtB));

    await fsp.writeFile(
      path.join(rendersDirA, 'jobs.json'),
      JSON.stringify([
        {
          jobId: 'exp_yt_a',
          projectSlug: 'renders-a',
          projectTitle: 'Project Alpha',
          projectRevision: 1,
          preset: 'hero_16x9_master',
          renderCategory: 'render',
          destinationId: 'youtube_16x9_1080p',
          destinationName: 'YouTube 16:9 1080p',
          aspect: '16:9',
          fps: 24,
          durationSec: 12,
          sizeBytes: statYtA.size,
          musicLockState: 'locked',
          musicLockTrack: 'theme.wav',
          exportedAt: '2026-05-01T10:00:00.000Z',
          status: 'completed',
          phase: 'completed',
          progressPct: 100,
          etaSeconds: 0,
          logs: [],
          outputs: [{ kind: 'video', filename: fileYtA, relPath: `renders/${fileYtA}`, sizeBytes: statYtA.size, mimeType: 'image/png', renderCategory: 'render' }],
          createdAt: '2026-05-01T10:00:00.000Z',
          updatedAt: '2026-05-01T10:00:00.000Z',
          completedAt: '2026-05-01T10:00:00.000Z',
        },
        {
          jobId: 'exp_feed_a',
          projectSlug: 'renders-a',
          projectTitle: 'Project Alpha',
          projectRevision: 1,
          preset: 'instagram_4x5_feed',
          renderCategory: 'render',
          destinationId: 'reply_4x5',
          destinationName: '4:5 feed',
          aspect: '4:5',
          fps: 24,
          durationSec: 12,
          sizeBytes: statFeedA.size,
          musicLockState: 'locked',
          musicLockTrack: 'theme.wav',
          exportedAt: '2026-05-01T11:00:00.000Z',
          status: 'completed',
          phase: 'completed',
          progressPct: 100,
          etaSeconds: 0,
          logs: [],
          outputs: [{ kind: 'video', filename: fileFeedA, relPath: `renders/${fileFeedA}`, sizeBytes: statFeedA.size, mimeType: 'image/png', renderCategory: 'render' }],
          createdAt: '2026-05-01T11:00:00.000Z',
          updatedAt: '2026-05-01T11:00:00.000Z',
          completedAt: '2026-05-01T11:00:00.000Z',
        },
        {
          jobId: 'exp_prev_a',
          projectSlug: 'renders-a',
          projectTitle: 'Project Alpha',
          projectRevision: 1,
          preset: 'preview_540p',
          renderCategory: 'preview',
          destinationId: 'preview_540p',
          destinationName: '540p Preview',
          aspect: '16:9',
          fps: 24,
          durationSec: 12,
          sizeBytes: statPrevA.size,
          musicLockState: 'locked',
          musicLockTrack: 'theme.wav',
          exportedAt: '2026-05-01T12:00:00.000Z',
          status: 'completed',
          phase: 'completed',
          progressPct: 100,
          etaSeconds: 0,
          logs: [],
          outputs: [{ kind: 'video', filename: filePrevA, relPath: `renders/${filePrevA}`, sizeBytes: statPrevA.size, mimeType: 'image/png', renderCategory: 'preview' }],
          createdAt: '2026-05-01T12:00:00.000Z',
          updatedAt: '2026-05-01T12:00:00.000Z',
          completedAt: '2026-05-01T12:00:00.000Z',
        },
        {
          jobId: 'rough_a',
          projectSlug: 'renders-a',
          projectTitle: 'Project Alpha',
          projectRevision: 1,
          preset: 'preview_540p',
          renderCategory: 'preview',
          destinationId: 'rough_cut',
          destinationName: 'Rough Cut Proxy',
          aspect: '16:9',
          fps: 24,
          durationSec: 12,
          sizeBytes: statRoughA.size,
          musicLockState: 'locked',
          musicLockTrack: 'theme.wav',
          exportedAt: '2026-05-01T12:30:00.000Z',
          status: 'completed',
          phase: 'completed',
          progressPct: 100,
          etaSeconds: 0,
          logs: [],
          outputs: [{ kind: 'video', filename: fileRoughA, relPath: `renders/${fileRoughA}`, sizeBytes: statRoughA.size, mimeType: 'image/png', renderCategory: 'preview' }],
          createdAt: '2026-05-01T12:30:00.000Z',
          updatedAt: '2026-05-01T12:30:00.000Z',
          completedAt: '2026-05-01T12:30:00.000Z',
        },
      ]),
      'utf8',
    );

    await fsp.writeFile(
      path.join(rendersDirB, 'jobs.json'),
      JSON.stringify([
        {
          jobId: 'exp_yt_b',
          projectSlug: 'renders-b',
          projectTitle: 'Project Beta',
          projectRevision: 0,
          preset: 'hero_16x9_master',
          renderCategory: 'render',
          destinationId: 'youtube_16x9_1080p',
          destinationName: 'YouTube 16:9 1080p',
          aspect: '16:9',
          fps: 30,
          durationSec: 20,
          sizeBytes: statYtB.size,
          musicLockState: 'unlocked',
          exportedAt: '2026-05-02T09:00:00.000Z',
          status: 'completed',
          phase: 'completed',
          progressPct: 100,
          etaSeconds: 0,
          logs: [],
          outputs: [{ kind: 'video', filename: fileYtB, relPath: `renders/${fileYtB}`, sizeBytes: statYtB.size, mimeType: 'image/png', renderCategory: 'render' }],
          createdAt: '2026-05-02T09:00:00.000Z',
          updatedAt: '2026-05-02T09:00:00.000Z',
          completedAt: '2026-05-02T09:00:00.000Z',
        },
      ]),
      'utf8',
    );

    // 1. kind=render returns final exports ONLY (no previews or rough cuts)
    const libRender = await (await fetch(`${srv.origin}/api/projects/renders-a/library?kind=render`)).json();
    expect(libRender.ok).toBe(true);
    expect(libRender.items.map((i) => i.name)).toEqual([fileFeedA, fileYtA]);
    const item = libRender.items[0];
    expect(item.renderCategory).toBe('render');
    expect(item.posterUrl).toBeTruthy();
    expect(item.destinationId).toBe('reply_4x5');
    expect(item.destinationName).toBe('4:5 feed');
    expect(item.aspect).toBe('4:5');
    expect(item.fps).toBe(24);
    expect(item.durationSec).toBe(12);
    expect(item.projectSlug).toBe('renders-a');
    expect(item.projectTitle).toBe('Project Alpha');
    expect(item.projectRevision).toBe(1);
    expect(item.exportedAt).toBe('2026-05-01T11:00:00.000Z');
    expect(item.sizeBytes).toBe(statFeedA.size);
    expect(item.musicLockState).toBe('locked');
    expect(item.absPath).toBe(path.join(rendersDirA, fileFeedA));
    expect(item.relPath).toBe(`renders/${fileFeedA}`);
    expect(item.rendersDirAbsPath).toBe(rendersDirA);

    // 2. kind=preview returns ONLY previews & rough cuts
    const libPreview = await (await fetch(`${srv.origin}/api/projects/renders-a/library?kind=preview`)).json();
    expect(libPreview.items.map((i) => i.name)).toEqual([fileRoughA, filePrevA]);
    expect(libPreview.items.every((i) => i.renderCategory === 'preview')).toBe(true);

    // 3. Cross-project GET /api/renders sorted newest first, excluding previews
    const allRenders = await (await fetch(`${srv.origin}/api/renders`)).json();
    expect(allRenders.ok).toBe(true);
    expect(allRenders.renders.map((r) => r.name)).toEqual([fileYtB, fileFeedA, fileYtA]);
    expect(allRenders.renders.every((r) => r.renderCategory === 'render')).toBe(true);

    // Filter by ?project= and ?destination=
    const byProject = await (await fetch(`${srv.origin}/api/renders?project=renders-a`)).json();
    expect(byProject.renders.map((r) => r.name)).toEqual([fileFeedA, fileYtA]);

    const byDest = await (await fetch(`${srv.origin}/api/renders?destination=${encodeURIComponent('4:5 feed')}`)).json();
    expect(byDest.renders.map((r) => r.name)).toEqual([fileFeedA]);

    // 4. vs library ls --kind render [--destination] & --kind preview match identically
    const cliRenders = await invokeCli(['library', 'ls', '--kind', 'render', '--destination', '4:5 feed', '--json']);
    expect(cliRenders.code).toBe(0);
    expect(JSON.parse(cliRenders.stdout).items.map((i) => i.name)).toEqual([fileFeedA]);

    const cliPreviews = await invokeCli(['library', 'ls', '--kind', 'preview', '--json']);
    expect(cliPreviews.code).toBe(0);
    expect(JSON.parse(cliPreviews.stdout).items.map((i) => i.name)).toEqual([fileRoughA, filePrevA]);
  });

  // ==========================================================================
  // 3. SHA-256 Import Deduplication, Validation, import-inbox & media_imported SSE
  // ==========================================================================
  it('enforces SHA-256 import dedupe, 415/413 validation, import-inbox containment, ChangeLog attribution & media_imported SSE', async () => {
    expect((await invokeCli(['projects', 'new', 'import-demo', '--title', 'Import Demo', '--json'])).code).toBe(0);
    expect((await invokeCli(['projects', 'use', 'import-demo', '--json'])).code).toBe(0);

    // Subscribe to SSE /api/events to observe media_imported broadcasts
    const sseEvents = [];
    const sseAbort = new AbortController();
    const sseRes = await fetch(`${srv.origin}/api/events`, { signal: sseAbort.signal });
    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();
    let sseBuf = '';
    const pump = (async () => {
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          sseBuf += decoder.decode(value, { stream: true });
          const parts = sseBuf.split('\n\n');
          sseBuf = parts.pop() || '';
          for (const part of parts) {
            const dataLine = part.split('\n').find((l) => l.startsWith('data: '));
            if (dataLine) {
              try {
                sseEvents.push(JSON.parse(dataLine.slice(6)));
              } catch {
                // ignore
              }
            }
          }
        }
      } catch {
        // aborted on cleanup
      }
    })();

    try {
      // 1. First import via vs media import
      const imp1 = await invokeCli(['media', 'import', samplePngA, '--actor-kind', 'owner', '--actor-name', 'OwnerDrop', '--json']);
      expect(imp1.code).toBe(0);
      const imp1Json = JSON.parse(imp1.stdout);
      expect(imp1Json.duplicate).toBe(false);
      expect(imp1Json.sha256).toMatch(/^[a-f0-9]{64}$/);
      expect(imp1Json.asset.thumbRelPath).toMatch(/^thumbs\/med_.*\.jpg$/);

      // Original file untouched!
      const origStat = await fsp.stat(samplePngA);
      expect(origStat.isFile()).toBe(true);

      // Verify ChangeLog entry "Added plate-a.png to Library"
      const projAfter1 = await (await fetch(`${srv.origin}/api/projects/import-demo`)).json();
      expect(projAfter1.changeLog.some((e) => e.summary === 'Added plate-a.png to Library' && e.actor.kind === 'owner')).toBe(true);

      // 2. Duplicate upload via POST /media/upload (same bytes, different filename)
      const bytesA = await fsp.readFile(samplePngA);
      const dupUpload = await fetch(`${srv.origin}/api/projects/import-demo/media/upload`, {
        method: 'POST',
        headers: {
          'Content-Type': 'image/png',
          'x-filename': 'plate-a-copy.png',
        },
        body: bytesA,
      });
      expect(dupUpload.status).toBe(200);
      const dupJson = await dupUpload.json();
      expect(dupJson.ok).toBe(true);
      expect(dupJson.duplicate).toBe(true);
      expect(dupJson.message).toBe('Already in Library');
      expect(dupJson.existingAsset.id).toBe(imp1Json.mediaId);
      expect(dupJson.asset.id).toBe(imp1Json.mediaId);

      // Duplicate via POST /media/import
      const dupImport = await fetch(`${srv.origin}/api/projects/import-demo/media/import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sourcePath: 'fixtures/plate-a.png' }),
      });
      expect(dupImport.status).toBe(200);
      const dupImportJson = await dupImport.json();
      expect(dupImportJson.duplicate).toBe(true);
      expect(dupImportJson.message).toBe('Already in Library');

      // mediaBin count stays 1 (no duplicate!)
      const projAfterDup = await (await fetch(`${srv.origin}/api/projects/import-demo`)).json();
      expect(projAfterDup.mediaBin.length).toBe(1);

      // 3. Unsupported file type -> 415 unsupported_media_type with plain 1-sentence error
      const badTypeRes = await fetch(`${srv.origin}/api/projects/import-demo/media/upload`, {
        method: 'POST',
        headers: {
          'Content-Type': 'text/plain',
          'x-filename': 'notes.txt',
        },
        body: Buffer.from('not media bytes'),
      });
      expect(badTypeRes.status).toBe(415);
      const badTypeJson = await badTypeRes.json();
      expect(badTypeJson.code).toBe('unsupported_media_type');
      expect(badTypeJson.error).toMatch(/not a supported video, image, or audio/i);

      // 4. Max file size enforcement -> 413 file_too_large (via configurable env var)
      const prevMax = process.env.VIDEO_STUDIO_MAX_IMPORT_BYTES;
      process.env.VIDEO_STUDIO_MAX_IMPORT_BYTES = '64';
      try {
        const bigRes = await fetch(`${srv.origin}/api/projects/import-demo/media/upload`, {
          method: 'POST',
          headers: {
            'Content-Type': 'image/png',
            'x-filename': 'plate-b.png',
          },
          body: await fsp.readFile(samplePngB),
        });
        expect(bigRes.status).toBe(413);
        const bigJson = await bigRes.json();
        expect(bigJson.code).toBe('file_too_large');
        expect(bigJson.error).toMatch(/exceeds the maximum import size/i);
      } finally {
        if (prevMax === undefined) delete process.env.VIDEO_STUDIO_MAX_IMPORT_BYTES;
        else process.env.VIDEO_STUDIO_MAX_IMPORT_BYTES = prevMax;
      }

      // 5. POST /api/projects/:slug/media/import-inbox (COD-3385 containment + dedupe + SSE)
      const escapeRes = await fetch(`${srv.origin}/api/projects/import-demo/media/import-inbox`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ paths: ['../escape.png'] }),
      });
      expect(escapeRes.status).toBe(403);

      const absEscapeRes = await fetch(`${srv.origin}/api/projects/import-demo/media/import-inbox`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ paths: [samplePngInbox] }),
      });
      expect(absEscapeRes.status).toBe(403);

      const inboxOk = await fetch(`${srv.origin}/api/projects/import-demo/media/import-inbox`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          paths: ['inbox/drop-card.png'],
          actor: { kind: 'owner', name: 'HostDrop' },
        }),
      });
      expect(inboxOk.status).toBe(201);
      const inboxJson = await inboxOk.json();
      expect(inboxJson.ok).toBe(true);
      expect(inboxJson.imported.length).toBe(1);
      expect(inboxJson.imported[0].name).toBe('drop-card.png');
      expect(inboxJson.imported[0].sha256).toMatch(/^[a-f0-9]{64}$/);

      // Re-importing same inbox path deduplicates cleanly
      const inboxDup = await fetch(`${srv.origin}/api/projects/import-demo/media/import-inbox`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ paths: ['inbox/drop-card.png'] }),
      });
      expect(inboxDup.status).toBe(200);
      const inboxDupJson = await inboxDup.json();
      expect(inboxDupJson.duplicate).toBe(true);
      expect(inboxDupJson.message).toBe('Already in Library');

      // Wait briefly for SSE events to flush
      await new Promise((r) => setTimeout(r, 100));
      const importedEvents = sseEvents.filter((e) => e.type === 'media_imported' && e.projectSlug === 'import-demo');
      expect(importedEvents.length).toBe(2);
      expect(importedEvents.map((e) => e.asset.name)).toEqual(['plate-a.png', 'drop-card.png']);
    } finally {
      sseAbort.abort();
      await pump;
    }
  });

  // ==========================================================================
  // 4. Global --dry-run, vs diff --since, swap_clips, --ripple, shortcut moves,
  //    contact-sheet (480px PNG), filmstrip PNG, and snapshot (Chromium teardown)
  // ==========================================================================
  it('supports global --dry-run, vs diff --since, swap_clips, --ripple, shortcut clip moves, 480px contact-sheet, filmstrip, and snapshot teardown', async () => {
    expect((await invokeCli(['projects', 'new', 'ops-visual', '--title', 'Ops & Visual Demo', '--fps', '24', '--json'])).code).toBe(0);
    expect((await invokeCli(['projects', 'use', 'ops-visual', '--json'])).code).toBe(0);

    // Import two speed-locked shot slots with keys, refs, acts & takes
    const edlRes = await fetch(`${srv.origin}/api/projects/ops-visual/slots/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        shots: [
          {
            shot: 'SH01',
            act: 'Act 1',
            cut: 0,
            src_in: 0,
            src_out: 48,
            frames: 48,
            keys: [{ id: 'kf-f000', frameIndex: 0, sourceGuideFrame: 1, path: 'fixtures/plate-a.png' }],
            refs: [{ role: 'character', label: 'Hero Ref', path: 'fixtures/plate-a.png' }],
            status: 'keys_ok',
          },
          {
            shot: 'SH02',
            act: 'Act 2',
            cut: 0,
            src_in: 0,
            src_out: 72,
            frames: 72,
            keys: [{ id: 'kf-f000', frameIndex: 0, sourceGuideFrame: 1, path: 'fixtures/plate-b.png' }],
            refs: [{ role: 'style', label: 'Mood Ref', path: 'fixtures/plate-b.png' }],
            status: 'ready',
          },
        ],
      }),
    });
    expect(edlRes.status).toBe(200);

    // Add a take on SH01 and select it
    expect((await invokeCli(['slot', 'take', 'add', 'SH01', '--file', 'fixtures/plate-a.png', '--id', 't1', '--json'])).code).toBe(0);
    expect((await invokeCli(['slot', 'take', 'select', 'SH01', 't1', '--json'])).code).toBe(0);

    const projBeforeDry = await (await fetch(`${srv.origin}/api/projects/ops-visual`)).json();
    const revBeforeDry = projBeforeDry.metadata.revision;
    const sh01Id = projBeforeDry.timeline.clips.find((c) => c.slot?.shotId === 'SH01').id;
    const sh02Id = projBeforeDry.timeline.clips.find((c) => c.slot?.shotId === 'SH02').id;

    // 1. Global --dry-run (valid op -> zero mutation, wouldRevision = rev + 1)
    const dryOk = await invokeCli([
      'clip', 'move', sh01Id, '--to', '4', '--no-snap', '--dry-run', '--json',
    ]);
    expect(dryOk.code).toBe(0);
    const dryOkJson = JSON.parse(dryOk.stdout);
    expect(dryOkJson.ok).toBe(true);
    expect(dryOkJson.dryRun).toBe(true);
    expect(dryOkJson.revision).toBe(revBeforeDry);
    expect(dryOkJson.wouldRevision).toBe(revBeforeDry + 1);
    expect(dryOkJson.refusals).toEqual([]);

    // Global --dry-run (refusal: speed-locked slot set_speed -> reports refusal, zero mutation)
    const dryRefusal = await invokeCli(['ops', 'apply', '-', '--dry-run', '--json'], {
      stdinText: JSON.stringify([{ op: 'set_speed', clipId: sh01Id, playbackRate: 1.5 }]),
    });
    expect(dryRefusal.code).toBe(1);
    const dryRefJson = JSON.parse(dryRefusal.stdout);
    expect(dryRefJson.ok).toBe(false);
    expect(dryRefJson.dryRun).toBe(true);
    expect(dryRefJson.revision).toBe(revBeforeDry);
    expect(dryRefJson.wouldRevision).toBe(revBeforeDry);
    expect(dryRefJson.refusals.length).toBe(1);
    expect(dryRefJson.refusals[0].code).toBe('slot_speed_locked');

    // Confirm ZERO mutation occurred on disk after both dry-runs
    const projAfterDry = await (await fetch(`${srv.origin}/api/projects/ops-visual`)).json();
    expect(projAfterDry.metadata.revision).toBe(revBeforeDry);
    expect(projAfterDry.timeline.clips.find((c) => c.id === sh01Id).startSec).toBe(0);

    // 2. swap_clips via vs clip swap preserving refs, keys, takes, slot, and speed lock!
    const swapRes = await invokeCli(['clip', 'swap', sh01Id, sh02Id, '--json']);
    expect(swapRes.code).toBe(0);
    const projAfterSwap = await (await fetch(`${srv.origin}/api/projects/ops-visual`)).json();
    const swapped01 = projAfterSwap.timeline.clips.find((c) => c.id === sh01Id);
    const swapped02 = projAfterSwap.timeline.clips.find((c) => c.id === sh02Id);
    // SH02 (3s) now starts at 0s, SH01 (2s) now starts at 3s — durations & all slot metadata preserved!
    expect(swapped02.startSec).toBe(0);
    expect(swapped02.durationSec).toBe(3);
    expect(swapped01.startSec).toBe(3);
    expect(swapped01.durationSec).toBe(2);
    expect(swapped01.slot.takes.length).toBe(1);
    expect(swapped01.slot.selectedTakeId).toBe('t1');
    expect(swapped01.slot.refs[0].label).toBe('Hero Ref');
    expect(swapped02.slot.keys[0].id).toBe('kf-f000');

    // Verify swap_clips respects 10-second owner-cut lock (409 owner_cut_conflict)
    expect(
      (await invokeCli(['clip', 'add', '--id', 'c_lock_a', '--track', 'trk_overlay_1', '--name', 'Lock A', '--start', '0', '--duration', '1', '--json'])).code,
    ).toBe(0);
    expect(
      (await invokeCli(['clip', 'add', '--id', 'c_lock_b', '--track', 'trk_overlay_1', '--name', 'Lock B', '--start', '1', '--duration', '1', '--json'])).code,
    ).toBe(0);
    expect(
      (await invokeCli(['transition', 'set', 'c_lock_a', '--type', 'fade', '--duration', '0.2', '--actor-kind', 'owner', '--json'])).code,
    ).toBe(0);
    const swapLocked = await invokeCli(['clip', 'swap', 'c_lock_a', 'c_lock_b']);
    expect(swapLocked.code).toBe(1);
    expect(swapLocked.stderr).toMatch(/cut recently edited by owner/i);
    // Clean up lock test clips as owner
    expect((await invokeCli(['clip', 'rm', 'c_lock_a', '--actor-kind', 'owner', '--json'])).code).toBe(0);
    expect((await invokeCli(['clip', 'rm', 'c_lock_b', '--actor-kind', 'owner', '--json'])).code).toBe(0);

    // 3. --ripple & shortcut moves (--before --ripple, --after, --to-bar)
    // Move SH01 (at 3..5) --before SH02 (at 0..3) with --ripple -> SH01 at 0..2, SH02 ripples to 2..5 (speed-locked!)
    const rippleMove = await invokeCli(['clip', 'move', sh01Id, '--before', sh02Id, '--ripple', '--json']);
    expect(rippleMove.code).toBe(0);
    const projAfterRipple = await (await fetch(`${srv.origin}/api/projects/ops-visual`)).json();
    const r01 = projAfterRipple.timeline.clips.find((c) => c.id === sh01Id);
    const r02 = projAfterRipple.timeline.clips.find((c) => c.id === sh02Id);
    expect(r01.startSec).toBe(0);
    expect(r01.durationSec).toBe(2);
    expect(r02.startSec).toBe(2);
    expect(r02.durationSec).toBe(3);

    // Add a regular clip, test --after, --to-bar, and remove --ripple
    expect((await invokeCli(['clip', 'add', '--id', 'c_extra', '--track', 'trk_video_1', '--name', 'Extra', '--start', '5', '--duration', '1', '--json'])).code).toBe(0);
    // Set beatGrid (120 BPM => 1 bar = 2.0s; bar 4 = 6.0s)
    expect(
      (
        await invokeCli(['ops', 'apply', '-', '--json'], {
          stdinText: JSON.stringify([{ op: 'set_beat_grid', bpm: 120, fps: 24, beats: [] }]),
        })
      ).code,
    ).toBe(0);
    expect((await invokeCli(['clip', 'move', 'c_extra', '--to-bar', '4', '--json'])).code).toBe(0);
    const afterBar = await (await fetch(`${srv.origin}/api/projects/ops-visual`)).json();
    expect(afterBar.timeline.clips.find((c) => c.id === 'c_extra').startSec).toBe(6);

    expect((await invokeCli(['clip', 'move', 'c_extra', '--after', sh02Id, '--json'])).code).toBe(0);
    const afterClipMove = await (await fetch(`${srv.origin}/api/projects/ops-visual`)).json();
    expect(afterClipMove.timeline.clips.find((c) => c.id === 'c_extra').startSec).toBe(5);

    // Remove SH01 (0..2) with --ripple -> SH02 shifts left from 2 -> 0, c_extra shifts left from 5 -> 3!
    expect((await invokeCli(['clip', 'rm', sh01Id, '--ripple', '--json'])).code).toBe(0);
    const afterRippleRm = await (await fetch(`${srv.origin}/api/projects/ops-visual`)).json();
    expect(afterRippleRm.timeline.clips.find((c) => c.id === sh02Id).startSec).toBe(0);
    expect(afterRippleRm.timeline.clips.find((c) => c.id === 'c_extra').startSec).toBe(3);

    // 4. vs diff --since <revBeforeDry>: plain-English summaries, zero raw snake_case op dumps
    const diffRes = await invokeCli(['diff', '--since', String(revBeforeDry), '--json']);
    expect(diffRes.code).toBe(0);
    const diffJson = JSON.parse(diffRes.stdout);
    expect(diffJson.count).toBeGreaterThanOrEqual(4);
    for (const ch of diffJson.changes) {
      expect(ch.revision).toBeGreaterThan(revBeforeDry);
      expect(ch.summary).not.toMatch(/\b(add_clip|move_clip|remove_clip|swap_clips|set_beat_grid)\b/);
    }
    expect(diffJson.changes.some((c) => /Swapped/i.test(c.summary))).toBe(true);

    // 5. vs contact-sheet --per act --out <file.png>: valid 480px-wide PNG + zero leaked Chromium
    const sheetOut = path.join(tempRoot, 'sheet-480.png');
    const sheetRes = await invokeCli(['contact-sheet', '--per', 'act', '--out', sheetOut, '--json']);
    expect(sheetRes.code).toBe(0);
    const sheetJson = JSON.parse(sheetRes.stdout);
    expect(sheetJson.width).toBe(480);
    expect(sheetJson.per).toBe('act');
    const sheetDims = assertValidPng(await fsp.readFile(sheetOut));
    expect(sheetDims.width).toBe(480);
    expect(sheetDims.height).toBeGreaterThan(100);
    expect(getActiveBrowserCount()).toBe(0);

    // 6. vs filmstrip --range 0-1.5 --every 0.5 --out <file.png>: valid PNG strip
    const stripOut = path.join(tempRoot, 'filmstrip.png');
    const stripRes = await invokeCli(['filmstrip', '--range', '0-1.5', '--every', '0.5', '--out', stripOut, '--json']);
    expect(stripRes.code).toBe(0);
    const stripJson = JSON.parse(stripRes.stdout);
    expect(stripJson.frameCount).toBe(4);
    const stripDims = assertValidPng(await fsp.readFile(stripOut));
    expect(stripDims.width).toBe(640);
    expect(stripDims.height).toBe(90);

    // 7. vs snapshot --width 640 --height 360 --theme emerald --out <file.png>: valid PNG + Chromium torn down in finally!
    const snapOut = path.join(tempRoot, 'snapshot-emerald.png');
    const snapRes = await invokeCli([
      'snapshot', '--width', '640', '--height', '360', '--theme', 'emerald', '--out', snapOut, '--json',
    ]);
    expect(snapRes.code).toBe(0);
    const snapJson = JSON.parse(snapRes.stdout);
    expect(snapJson.theme).toBe('emerald');
    const snapDims = assertValidPng(await fsp.readFile(snapOut));
    expect(snapDims.width).toBe(640);
    expect(snapDims.height).toBe(360);
    expect(getActiveBrowserCount()).toBe(0);
  }, 90_000);
});
