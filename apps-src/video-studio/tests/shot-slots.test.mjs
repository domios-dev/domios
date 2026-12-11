import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startServer } from '../server/index.mjs';
import { probeMediaFile, runCommandCapture } from '../server/media.mjs';
import { resolveShotSlotPlayback } from '../server/projects.mjs';
import { runCli } from '../src/cli/vs-cli.mjs';

describe('Generalized Shot Slots / Placeholders, Speed Lock, HOLD Cascade, Queue & Rough-Cut Proxy', () => {
  let tempRoot;
  let srv;
  let contextFile;
  let takeVideoRel;
  let guideVideoRel;
  let musicAudioPath;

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
        DOMIOS_AGENT_NAME: 'slots-test-agent',
        ...extraEnv,
      },
    });
    return { code, stdout, stderr };
  }

  beforeAll(async () => {
    tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'vs-slots-test-'));
    contextFile = path.join(tempRoot, '.vs-context.json');
    await fsp.mkdir(path.join(tempRoot, 'assets', 'takes'), { recursive: true });
    await fsp.mkdir(path.join(tempRoot, 'assets', 'guides'), { recursive: true });
    await fsp.mkdir(path.join(tempRoot, 'assets', 'audio'), { recursive: true });

    takeVideoRel = 'assets/takes/sh01_t1.mp4';
    guideVideoRel = 'assets/guides/sh02_guide.mp4';
    musicAudioPath = path.join(tempRoot, 'assets', 'audio', 'score-lock.wav');

    // Synthesize tiny 320x180 color take plate (-threads 2, libx264 ultrafast)
    const rTake = await runCommandCapture('ffmpeg', [
      '-y',
      '-v',
      'error',
      '-threads',
      '2',
      '-f',
      'lavfi',
      '-i',
      'color=c=0x22c55e:s=320x180:r=24:d=0.5',
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-pix_fmt',
      'yuv420p',
      path.join(tempRoot, takeVideoRel),
    ]);
    if (rTake.exitCode !== 0) throw new Error(`ffmpeg take fixture failed: ${rTake.stderr}`);

    // Synthesize tiny 320x180 guide pass video (-threads 2, libx264 ultrafast)
    const rGuide = await runCommandCapture('ffmpeg', [
      '-y',
      '-v',
      'error',
      '-threads',
      '2',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=320x180:rate=24:duration=0.5',
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-pix_fmt',
      'yuv420p',
      path.join(tempRoot, guideVideoRel),
    ]);
    if (rGuide.exitCode !== 0) throw new Error(`ffmpeg guide fixture failed: ${rGuide.stderr}`);

    // Synthesize 2s locked music audio bed
    const rMusic = await runCommandCapture('ffmpeg', [
      '-y',
      '-v',
      'error',
      '-threads',
      '2',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=330:sample_rate=48000:duration=2.0',
      '-c:a',
      'pcm_s16le',
      musicAudioPath,
    ]);
    if (rMusic.exitCode !== 0) throw new Error(`ffmpeg music fixture failed: ${rMusic.stderr}`);

    srv = await startServer({
      host: '127.0.0.1',
      port: 0,
      workspaceDir: tempRoot,
      projectsDir: path.join(tempRoot, 'projects'),
      keepaliveMs: 5000,
    });

    expect((await invokeCli(['projects', 'new', 'slot-film', '--title', 'Slot Film', '--fps', '24', '--json'])).code).toBe(0);
    expect((await invokeCli(['projects', 'use', 'slot-film', '--json'])).code).toBe(0);
  }, 60_000);

  afterAll(async () => {
    if (srv) await srv.close();
    if (tempRoot) await fsp.rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  });

  it('imports a 5-shot EDL with --dry-run and re-import diff verifying ZERO duplicates', async () => {
    const edlPath = path.join(tempRoot, 'edl-5shots.json');
    const shots = [
      {
        cut: 1,
        shot: 'sh01',
        act: 'Act I',
        src_in: 1,
        src_out: 13,
        edit_in: 0,
        edit_out: 12,
        frames: 12,
        speed: 1.0,
        prompt: 'Wide establishing rooftop skyline',
        risk: 2,
      },
      {
        cut: 2,
        shot: 'sh02',
        act: 'Act I',
        src_in: 1,
        src_out: 13,
        edit_in: 12,
        edit_out: 24,
        frames: 12,
        speed: 1.0,
        guide_passes: [{ kind: 'depth', label: 'Depth Pass', path: guideVideoRel }],
        prompt: 'Tracking push through corridor',
        risk: 6,
      },
      {
        cut: 3,
        shot: 'sh03',
        act: 'Act II',
        src_in: 1,
        src_out: 13,
        edit_in: 24,
        edit_out: 36,
        frames: 12,
        speed: 1.0,
        prompt: 'Close-up hand on control dial',
        risk: 9,
      },
      {
        cut: 4,
        shot: 'sh04',
        act: 'Act II',
        src_in: 1,
        src_out: 13,
        edit_in: 36,
        edit_out: 48,
        frames: 12,
        speed: 1.0,
        prompt: 'Subject turns toward horizon (live)',
        risk: 8,
      },
      {
        cut: 5,
        shot: 'sh04',
        act: 'Act II',
        src_in: 12,
        src_out: 13,
        edit_in: 48,
        edit_out: 60,
        frames: 12,
        speed: 1.0,
        hold_frames: 12,
        rule: 'freeze_tail',
        prompt: 'Subject turns toward horizon (freeze)',
        risk: 4,
      },
    ];
    await fsp.writeFile(edlPath, JSON.stringify({ shots }, null, 2), 'utf8');

    // 1. --dry-run produces diff without mutating project
    const dryRes = await invokeCli(['slots', 'import', edlPath, '--dry-run', '--json']);
    expect(dryRes.code).toBe(0);
    const dryJson = JSON.parse(dryRes.stdout);
    expect(dryJson.dryRun).toBe(true);
    expect(dryJson.created).toBe(5);
    expect(dryJson.revision).toBe(0);

    const projBefore = await (await fetch(`${srv.origin}/api/projects/slot-film`)).json();
    expect(projBefore.timeline.clips.length).toBe(0);

    // 2. Real import creates all 5 slots (including same shot 'sh04' across cuts 4 and 5)
    const impRes = await invokeCli(['slots', 'import', edlPath, '--json']);
    expect(impRes.code).toBe(0);
    const impJson = JSON.parse(impRes.stdout);
    expect(impJson.dryRun).toBe(false);
    expect(impJson.created).toBe(5);
    expect(impJson.updated).toBe(0);
    expect(impJson.unchanged).toBe(0);

    // 3. Re-import with 1 updated prompt -> 0 created, 1 updated, 4 unchanged, ZERO duplicates!
    shots[2].prompt = 'Close-up hand turning brass dial';
    await fsp.writeFile(edlPath, JSON.stringify({ shots }, null, 2), 'utf8');
    const reimpRes = await invokeCli(['slots', 'import', edlPath, '--json']);
    expect(reimpRes.code).toBe(0);
    const reimpJson = JSON.parse(reimpRes.stdout);
    expect(reimpJson.created).toBe(0);
    expect(reimpJson.updated).toBe(1);
    expect(reimpJson.unchanged).toBe(4);

    const projAfter = await (await fetch(`${srv.origin}/api/projects/slot-film`)).json();
    const slotClips = projAfter.timeline.clips.filter((c) => Boolean(c.slot));
    expect(slotClips.length).toBe(5);
    expect(slotClips.filter((c) => c.slot.shotId === 'sh04').length).toBe(2);
  });

  it('refuses speed != 1.0 with 409 slot_speed_locked on both slots/import and trim_clip / update_clip', async () => {
    // 1. EDL import with speed: 1.05
    const badEdlRes = await fetch(`${srv.origin}/api/projects/slot-film/slots/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        shots: [{ cut: 99, shot: 'sh99_fast', src_in: 1, src_out: 25, frames: 24, speed: 1.05 }],
      }),
    });
    expect(badEdlRes.status).toBe(409);
    const badEdlJson = await badEdlRes.json();
    expect(badEdlJson.code).toBe('slot_speed_locked');
    expect(badEdlJson.message).toContain('sh99_fast');

    // Find sh01 clipId
    const proj = await (await fetch(`${srv.origin}/api/projects/slot-film`)).json();
    const sh01 = proj.timeline.clips.find((c) => c.slot?.shotId === 'sh01');
    expect(sh01).toBeDefined();

    // 2. trim_clip attempting playbackRate: 0.95
    const trimRes = await fetch(`${srv.origin}/api/projects/slot-film/ops`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        actor: { kind: 'agent' },
        ops: [{ op: 'trim_clip', clipId: sh01.id, playbackRate: 0.95 }],
      }),
    });
    expect(trimRes.status).toBe(409);
    const trimJson = await trimRes.json();
    expect(trimJson.code).toBe('slot_speed_locked');
    expect(trimJson.message).toContain('sh01');

    // 3. update_clip attempting playbackRate: 0.95
    const updRes = await fetch(`${srv.origin}/api/projects/slot-film/ops`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        actor: { kind: 'agent' },
        ops: [{ op: 'update_clip', clipId: sh01.id, playbackRate: 0.95 }],
      }),
    });
    expect(updRes.status).toBe(409);
    const updJson = await updRes.json();
    expect(updJson.code).toBe('slot_speed_locked');
    expect(updJson.message).toContain('sh01');
  });

  it('enforces HOLD cascade (clears selectedTakeId, blocks standard export with 409 slot_on_hold, logs in changeLog, release restores exportability)', async () => {
    // Append take t1 on sh01 and verify append-only duplicate refusal
    const addTake1 = await invokeCli([
      'slot',
      'take',
      'add',
      'sh01',
      '--file',
      takeVideoRel,
      '--id',
      't1',
      '--seed',
      '42',
      '--json',
    ]);
    expect(addTake1.code).toBe(0);

    const dupTake = await invokeCli([
      'slot',
      'take',
      'add',
      'sh01',
      '--file',
      takeVideoRel,
      '--id',
      't1',
      '--json',
    ]);
    expect(dupTake.code).toBe(1);
    expect(dupTake.stdout).toContain('append-only');

    // Select take t1
    const selTake = await invokeCli(['slot', 'take', 'select', 'sh01', 't1', '--json']);
    expect(selTake.code).toBe(0);

    // Put sh01 on HOLD
    const holdRes = await invokeCli(['slot', 'hold', 'sh01', '--reason', 'camera drift on frame 6', '--json']);
    expect(holdRes.code).toBe(0);
    const holdJson = JSON.parse(holdRes.stdout);
    expect(holdJson.entry.summary).toBe('Put shot sh01 on HOLD: camera drift on frame 6');

    const projHeld = await (await fetch(`${srv.origin}/api/projects/slot-film`)).json();
    const sh01Held = projHeld.timeline.clips.find((c) => c.slot?.shotId === 'sh01');
    expect(sh01Held.slot.status).toBe('hold');
    expect(sh01Held.slot.selectedTakeId).toBeNull();
    expect(sh01Held.slot.holdReason).toBe('camera drift on frame 6');

    // Standard export MUST be refused with 409 slot_on_hold naming sh01 + reason
    const expRefused = await fetch(`${srv.origin}/api/projects/slot-film/exports`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ preset: 'preview_540p', width: 320, height: 180, fps: 24, startSec: 0, endSec: 0.5 }),
    });
    expect(expRefused.status).toBe(409);
    const expRefusedJson = await expRefused.json();
    expect(expRefusedJson.code).toBe('slot_on_hold');
    expect(expRefusedJson.message).toContain('sh01');
    expect(expRefusedJson.message).toContain('camera drift on frame 6');
    expect(expRefusedJson.heldSlots[0].shotId).toBe('sh01');

    // Release HOLD -> restores standard exportability
    const relRes = await invokeCli(['slot', 'release', 'sh01', '--status', 'take_qa', '--json']);
    expect(relRes.code).toBe(0);
    expect(JSON.parse(relRes.stdout).entry.summary).toContain('Released HOLD on shot sh01');

    // Re-select t1 so sh01 resolves to take again
    expect((await invokeCli(['slot', 'take', 'select', 'sh01', 't1', '--json'])).code).toBe(0);

    // Standard proxy export now succeeds (queued 202 and completes!)
    const expOk = await fetch(`${srv.origin}/api/projects/slot-film/exports`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ preset: 'preview_540p', width: 320, height: 180, fps: 24, startSec: 0, endSec: 0.5 }),
    });
    expect(expOk.status).toBe(202);
    const { jobId } = await expOk.json();
    let doneJob = null;
    const deadline = Date.now() + 45_000;
    while (Date.now() < deadline) {
      const poll = await (await fetch(`${srv.origin}/api/exports/${jobId}`)).json();
      if (poll.status === 'completed' || poll.status === 'failed') {
        doneJob = poll;
        break;
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    expect(doneJob?.status).toBe('completed');
  }, 60_000);

  it('orders slots/queue by gate readiness then risk (not timeline order) and exports <=320x180 rough-cut proxy resolving take -> grey guide -> slate', async () => {
    // Configure project-level custom slotGates (100% generalized!)
    const cfgPatch = await fetch(`${srv.origin}/api/config`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        slotGates: [
          { id: 'keys_gate', name: 'Keys Approved', stage: 'pre', verdictWords: ['Pass', 'Fail'], blocks: 'queue' },
        ],
      }),
    });
    expect(cfgPatch.status).toBe(200);

    // Set gate verdicts + risk scores so later timeline shots outrank earlier ones:
    // sh01 is 'selected' (excluded from active queue)
    // sh02 (timeline cut 2): keys_gate=Pass, risk=6
    // sh03 (timeline cut 3): keys_gate=Pass, risk=9  -> MUST BE #1 (gatesReady + highest risk)
    // sh04 cut 4 (timeline cut 4): keys_gate=Fail, risk=10 -> MUST BE AFTER passing shots despite higher risk
    expect((await invokeCli(['slot', 'gate', 'sh02', '--gate', 'keys_gate', '--verdict', 'Pass', '--json'])).code).toBe(0);
    expect((await invokeCli(['slot', 'gate', 'sh03', '--gate', 'keys_gate', '--verdict', 'Pass', '--json'])).code).toBe(0);
    expect((await invokeCli(['slot', 'gate', 'sh04', '--gate', 'keys_gate', '--verdict', 'Fail', '--json'])).code).toBe(0);
    expect((await invokeCli(['slot', 'set', 'sh03', '--risk', '9', '--owner-note', 'Hero focus pull', '--json'])).code).toBe(0);
    expect((await invokeCli(['slot', 'set', 'sh04', '--risk', '10', '--json'])).code).toBe(0);

    const queueRes = await invokeCli(['slots', 'queue', '--json']);
    expect(queueRes.code).toBe(0);
    const queueJson = JSON.parse(queueRes.stdout);
    const orderedShots = queueJson.queue.map((q) => q.shotId);
    // sh03 (passed, risk 9) MUST come before sh02 (passed, risk 6), and both MUST come before sh04 (failed gate)!
    expect(orderedShots[0]).toBe('sh03');
    expect(orderedShots[1]).toBe('sh02');
    expect(orderedShots.indexOf('sh04')).toBeGreaterThan(orderedShots.indexOf('sh02'));

    // Verify playback resolver hierarchy directly: take -> grey guide -> slate
    const proj = await (await fetch(`${srv.origin}/api/projects/slot-film`)).json();
    const sh01Clip = proj.timeline.clips.find((c) => c.slot?.shotId === 'sh01');
    const sh02Clip = proj.timeline.clips.find((c) => c.slot?.shotId === 'sh02');
    const sh03Clip = proj.timeline.clips.find((c) => c.slot?.shotId === 'sh03');
    expect(resolveShotSlotPlayback(sh01Clip, proj.mediaBin)).toMatchObject({ mode: 'take', isGrey: false });
    expect(resolveShotSlotPlayback(sh02Clip, proj.mediaBin)).toMatchObject({ mode: 'guide', isGrey: true });
    expect(resolveShotSlotPlayback(sh03Clip, proj.mediaBin)).toMatchObject({ mode: 'slate', isGrey: false });

    // Add locked music bed on trk_audio_1 and put sh04 on HOLD to verify rough-cut export is NEVER blocked by HOLD!
    expect(
      (
        await invokeCli([
          'clip',
          'add',
          '--id',
          'clip_music',
          '--track',
          'trk_audio_1',
          '--file',
          musicAudioPath,
          '--start',
          '0',
          '--duration',
          '2.0',
          '--json',
        ])
      ).code,
    ).toBe(0);
    expect((await invokeCli(['slot', 'hold', 'sh04', '--reason', 're-blocking', '--json'])).code).toBe(0);

    const roughOutPath = path.join(tempRoot, 'rough-cut-out.mp4');
    const roughRes = await invokeCli([
      'rough-cut',
      'export',
      '--width',
      '320',
      '--height',
      '180',
      '--fps',
      '24',
      '--start',
      '0',
      '--end',
      '1.5',
      '--out',
      roughOutPath,
      '--json',
    ]);
    expect(roughRes.code).toBe(0);
    const roughJson = JSON.parse(roughRes.stdout);
    expect(roughJson.ok).toBe(true);
    expect(roughJson.width).toBe(320);
    expect(roughJson.height).toBe(180);

    const modesByShot = Object.fromEntries(roughJson.slotSummary.map((s) => [s.shotId, s]));
    expect(modesByShot.sh01).toMatchObject({ mode: 'take', isGrey: false });
    expect(modesByShot.sh02).toMatchObject({ mode: 'guide', isGrey: true });
    expect(modesByShot.sh03).toMatchObject({ mode: 'slate', isGrey: false });

    const probed = await probeMediaFile(roughOutPath, 'rough_cut');
    const vStream = probed.raw.streams.find((s) => s.codec_type === 'video');
    const aStream = probed.raw.streams.find((s) => s.codec_type === 'audio');
    expect(vStream.codec_name).toBe('h264');
    expect(vStream.width).toBe(320);
    expect(vStream.height).toBe(180);
    expect(aStream.codec_name).toBe('aac');
  }, 60_000);
});
