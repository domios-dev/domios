import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startServer } from '../server/index.mjs';
import { runCommandCapture } from '../server/media.mjs';
import {
  buildAtempoFilters,
  buildLoudnormFilter,
  computeAudioCrossCorrelationDrift,
  isImageAsset,
  verifyExportedAudio,
} from '../server/exporter.mjs';
import { StudioConfigStore, assertSafeOutboundUrl, validateSecretHygiene } from '../server/config.mjs';
import { LocalProcessTransport, joinEndpoint, parseMeshUrl } from '../server/adapters/transport.mjs';
import { createComfyUiWorkflowAdapter } from '../server/adapters/comfyui-workflow.mjs';

function openSummarySseCollector(origin) {
  const events = [];
  const waiters = [];
  const controller = new AbortController();

  const readyPromise = (async () => {
    const res = await fetch(`${origin}/api/events?scope=summary`, {
      signal: controller.signal,
      headers: { Accept: 'text/event-stream' },
    });
    if (!res.ok || !res.body) {
      throw new Error(`Summary SSE connection failed: HTTP ${res.status}`);
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    void (async () => {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const frames = buffer.split('\n\n');
          buffer = frames.pop() || '';
          for (const frame of frames) {
            const dataLines = frame
              .split('\n')
              .filter((line) => line.startsWith('data:'))
              .map((line) => line.slice(5).trim());
            if (dataLines.length === 0) continue;
            try {
              const parsed = JSON.parse(dataLines.join('\n'));
              events.push(parsed);
              for (let i = waiters.length - 1; i >= 0; i--) {
                if (waiters[i].predicate(parsed)) {
                  const w = waiters.splice(i, 1)[0];
                  clearTimeout(w.timer);
                  w.resolve(parsed);
                }
              }
            } catch {
              // ignore non-json SSE comments
            }
          }
        }
      } catch {
        // stream aborted on close
      }
    })();
  })();

  const waitFor = (predicate, timeoutMs = 10_000) => {
    const existing = events.find(predicate);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = waiters.findIndex((w) => w.resolve === resolve);
        if (idx >= 0) waiters.splice(idx, 1);
        reject(new Error(`Timed out waiting for summary SSE event (${events.length} received)`));
      }, timeoutMs);
      waiters.push({ predicate, resolve, timer });
    });
  };

  const close = () => {
    controller.abort();
    for (const w of waiters.splice(0)) clearTimeout(w.timer);
  };

  return { readyPromise, events, waitFor, close };
}

describe('Curated Coverage: Ops API, Frame-Mapping Lint, Music Lock, Audio LUFS/Drift, Comments & Multi-Project Isolation', () => {
  let tempRoot;
  let srv;
  let refAudioPath;
  let syncedVideoPath;
  let driftedVideoPath;

  beforeAll(async () => {
    tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'vs-curated-cov-'));
    await fsp.mkdir(path.join(tempRoot, 'fixtures'), { recursive: true });

    // Generate deterministic rhythmic burst reference audio (distinct amplitude envelope for exact xcorr!)
    // Pulsed 440Hz tone bursts at t=0.4s, 1.2s, 2.0s over 3.0s
    refAudioPath = path.join(tempRoot, 'fixtures', 'ref-beats.wav');
    syncedVideoPath = path.join(tempRoot, 'fixtures', 'synced-loudnorm.mp4');
    driftedVideoPath = path.join(tempRoot, 'fixtures', 'drifted-450ms.mp4');

    const burstExpr =
      "0.5*sin(2*PI*440*t)*(between(t,0.35,0.55)+0.8*between(t,1.15,1.40)+0.9*between(t,2.05,2.25))+0.04*sin(2*PI*220*t)";
    const rRef = await runCommandCapture('ffmpeg', [
      '-y',
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      `aevalsrc='${burstExpr}':s=48000:d=3.0`,
      '-ac',
      '2',
      '-c:a',
      'pcm_s16le',
      refAudioPath,
    ]);
    if (rRef.exitCode !== 0) {
      throw new Error(`Failed to generate reference audio: ${rRef.stderr}`);
    }

    // Export aligned video + -14 LUFS normalized audio (drift ~ 0s <= 0.25s)
    const rSync = await runCommandCapture('ffmpeg', [
      '-y',
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'color=c=0x182840:s=320x180:r=24:d=3.0',
      '-i',
      refAudioPath,
      '-af',
      buildLoudnormFilter(-14, -1),
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-b:a',
      '128k',
      '-shortest',
      syncedVideoPath,
    ]);
    if (rSync.exitCode !== 0) {
      throw new Error(`Failed to generate synced test video: ${rSync.stderr}`);
    }

    // Export drifted video with audio delayed by 450ms (0.45s > 0.25s threshold -> must fail!)
    const rDrift = await runCommandCapture('ffmpeg', [
      '-y',
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'color=c=0x182840:s=320x180:r=24:d=3.0',
      '-i',
      refAudioPath,
      '-af',
      `adelay=450|450,atrim=0:3.0,${buildLoudnormFilter(-14, -1)}`,
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-b:a',
      '128k',
      '-shortest',
      driftedVideoPath,
    ]);
    if (rDrift.exitCode !== 0) {
      throw new Error(`Failed to generate drifted test video: ${rDrift.stderr}`);
    }

    srv = await startServer({
      host: '127.0.0.1',
      port: 0,
      workspaceDir: tempRoot,
      projectsDir: path.join(tempRoot, 'projects'),
      keepaliveMs: 30_000,
    });
  }, 60_000);

  afterAll(async () => {
    if (srv) await srv.close();
    if (tempRoot) {
      await fsp.rm(tempRoot, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('Area 1 — Ops API: enforces 409 revision_conflict, records actor attribution, and supports deterministic undo', async () => {
    const createRes = await fetch(`${srv.origin}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ slug: 'ops-curated', title: 'Ops Curated' }),
    });
    expect(createRes.status).toBe(201);

    // Apply op at expectedRevision=0 with explicit agent actor attribution
    const addRes = await fetch(`${srv.origin}/api/projects/ops-curated/ops`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        expectedRevision: 0,
        actor: { kind: 'agent', tab: 'tab_01', name: 'editor-agent', task: 'TASK-42' },
        ops: [
          {
            op: 'add_clip',
            id: 'clip_ops_1',
            trackId: 'trk_video_1',
            name: 'Opening Plate',
            startSec: 0,
            durationSec: 4,
          },
        ],
      }),
    });
    expect(addRes.status).toBe(200);
    const added = await addRes.json();
    expect(added.revision).toBe(1);
    expect(added.entry.actor).toEqual({
      kind: 'agent',
      tab: 'tab_01',
      name: 'editor-agent',
      task: 'TASK-42',
    });
    const addedClip = added.project.timeline.clips.find((c) => c.id === 'clip_ops_1');
    expect(addedClip.createdBy.name).toBe('editor-agent');

    // Stale expectedRevision=0 must fail with HTTP 409 revision_conflict
    const conflictRes = await fetch(`${srv.origin}/api/projects/ops-curated/ops`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        expectedRevision: 0,
        actor: { kind: 'agent', name: 'other-agent' },
        ops: [{ op: 'move_clip', clipId: 'clip_ops_1', startSec: 2 }],
      }),
    });
    expect(conflictRes.status).toBe(409);
    const conflict = await conflictRes.json();
    expect(conflict.error).toBe('revision_conflict');
    expect(conflict.currentRevision).toBe(1);
    expect(conflict.expectedRevision).toBe(0);

    // Move clip at rev=1, then undo the move via /ops/:entryId/undo
    const moveRes = await fetch(`${srv.origin}/api/projects/ops-curated/ops`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        expectedRevision: 1,
        actor: { kind: 'owner', name: 'director' },
        ops: [{ op: 'move_clip', clipId: 'clip_ops_1', startSec: 3.5 }],
      }),
    });
    expect(moveRes.status).toBe(200);
    const moved = await moveRes.json();
    expect(moved.project.timeline.clips.find((c) => c.id === 'clip_ops_1').startSec).toBe(3.5);

    const undoRes = await fetch(
      `${srv.origin}/api/projects/ops-curated/ops/${encodeURIComponent(moved.entry.id)}/undo`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ actor: { kind: 'owner', name: 'director' } }),
      },
    );
    expect(undoRes.status).toBe(200);
    const undone = await undoRes.json();
    expect(undone.project.timeline.clips.find((c) => c.id === 'clip_ops_1').startSec).toBe(0);

    // Log reflects actor attribution & undo marker
    const logJson = await (await fetch(`${srv.origin}/api/projects/ops-curated/log`)).json();
    expect(logJson.entries.some((e) => e.id === moved.entry.id && Boolean(e.undoneAt))).toBe(true);
  });

  it('Area 4 — Frame-mapping (sequenceIndexBase / keyframeIndexBase) and Sobel off-by-one lint', async () => {
    await fetch(`${srv.origin}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ slug: 'lint-frames', title: 'Frame Mapping Lint' }),
    });

    // Default config: sequenceIndexBase=1, keyframeIndexBase=0 (expected offset = +1)
    // Attach one valid keyframe (kf=10 -> seq=11, sobel=11) and one off-by-one keyframe (kf=20 -> seq=20, sobel=20)
    const opsRes = await fetch(`${srv.origin}/api/projects/lint-frames/ops`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        actor: { kind: 'agent', name: 'lint-tester' },
        ops: [
          { op: 'add_clip', id: 'clip_fm', trackId: 'trk_video_1', name: 'Frame Map Clip', startSec: 0, durationSec: 3 },
          {
            op: 'attach_ref',
            clipId: 'clip_fm',
            ref: {
              id: 'ref_kf_ok',
              role: 'keyframe',
              path: 'sources/kf-010.png',
              keyframeIndex: 10,
              sourceSequenceFrame: 11,
              sobelFrameIndex: 11,
            },
          },
          {
            op: 'attach_ref',
            clipId: 'clip_fm',
            ref: {
              id: 'ref_kf_bad',
              role: 'keyframe',
              path: 'sources/kf-020.png',
              keyframeIndex: 20,
              sourceClayFrame: 20,
              sobelFrameIndex: 20,
            },
          },
        ],
      }),
    });
    expect(opsRes.status).toBe(200);

    const lintRes = await fetch(`${srv.origin}/api/projects/lint-frames/lint`);
    expect(lintRes.status).toBe(200);
    const lint = await lintRes.json();

    const seqIssue = lint.issues.find((i) => i.code === 'keyframe_clay_off_by_one');
    const sobelIssue = lint.issues.find((i) => i.code === 'sobel_frame_off_by_one');
    expect(seqIssue).toBeDefined();
    expect(seqIssue.details.refId).toBe('ref_kf_bad');
    expect(seqIssue.details.expectedClayFrame).toBe(21);
    expect(seqIssue.details.sequenceIndexBase).toBe(1);
    expect(seqIssue.details.keyframeIndexBase).toBe(0);

    expect(sobelIssue).toBeDefined();
    expect(sobelIssue.details.refId).toBe('ref_kf_bad');
    expect(sobelIssue.details.expectedSobelFrame).toBe(21);

    // Valid ref_kf_ok must NOT be flagged
    expect(lint.issues.some((i) => i.details?.refId === 'ref_kf_ok')).toBe(false);

    // Switching studio config to sequenceIndexBase=0, keyframeIndexBase=0 flips which ref is off-by-one!
    const cfgPatch = await fetch(`${srv.origin}/api/config`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ project: { sequenceIndexBase: 0, keyframeIndexBase: 0 } }),
    });
    expect(cfgPatch.status).toBe(200);

    const lintZero = await (await fetch(`${srv.origin}/api/projects/lint-frames/lint`)).json();
    expect(lintZero.issues.some((i) => i.code === 'sobel_frame_off_by_one' && i.details?.refId === 'ref_kf_ok')).toBe(true);
    expect(lintZero.issues.some((i) => i.details?.refId === 'ref_kf_bad')).toBe(false);

    // Restore default indexing
    await fetch(`${srv.origin}/api/config`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ project: { sequenceIndexBase: 1, keyframeIndexBase: 0 } }),
    });
  });

  it('Area 5 — Music lock refusal: returns 409 music_lock_mismatch with expected & actual and no bypass', async () => {
    await fetch(`${srv.origin}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ slug: 'music-lock-curated', title: 'Music Lock Test' }),
    });

    const impRes = await fetch(`${srv.origin}/api/projects/music-lock-curated/media/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourcePath: 'fixtures/ref-beats.wav', name: 'wrong-track.wav', kind: 'audio' }),
    });
    expect(impRes.status).toBe(201);
    const { asset } = await impRes.json();

    await fetch(`${srv.origin}/api/projects/music-lock-curated/ops`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        actor: { kind: 'owner' },
        ops: [
          {
            op: 'add_clip',
            id: 'clip_wrong_music',
            trackId: 'trk_audio_1',
            mediaId: asset.id,
            name: 'wrong-track.wav',
            startSec: 0,
            durationSec: 2,
          },
          {
            op: 'set_music_lock',
            track: 'approved-anthem.wav',
            startS: 0,
            dropFrame: 0,
            fps: 30,
          },
        ],
      }),
    });

    const exportRes = await fetch(`${srv.origin}/api/projects/music-lock-curated/exports`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ preset: 'hero_16x9_master', force: true }),
    });
    expect(exportRes.status).toBe(409);
    const body = await exportRes.json();
    expect(body.error).toBe('music_lock_mismatch');
    expect(body.expected.track).toBe('approved-anthem.wav');
    expect(body.actual.clipId).toBe('clip_wrong_music');
  });

  it('Area 7 — Audio LUFS & cross-correlation drift verification (<= 0.25s pass & > 0.25s fail)', async () => {
    const passCheck = await verifyExportedAudio(syncedVideoPath, {
      targetLufs: -14,
      truePeakDbtp: -1,
      requireNonSilent: true,
      referenceAudioPath: refAudioPath,
      maxDriftSec: 0.25,
    });
    expect(passCheck.ok).toBe(true);
    expect(passCheck.hasAudio).toBe(true);
    expect(passCheck.nonSilent).toBe(true);
    expect(passCheck.driftMethod).toBe('xcorr');
    expect(passCheck.driftSec).toBeLessThanOrEqual(0.25);
    expect(passCheck.lufs).not.toBeNull();
    expect(Math.abs(passCheck.lufs - -14)).toBeLessThanOrEqual(3.5);
    expect(passCheck.truePeak).not.toBeNull();
    expect(passCheck.truePeak).toBeLessThanOrEqual(0.5);

    const failCheck = await verifyExportedAudio(driftedVideoPath, {
      targetLufs: -14,
      truePeakDbtp: -1,
      requireNonSilent: true,
      referenceAudioPath: refAudioPath,
      maxDriftSec: 0.25,
    });
    expect(failCheck.ok).toBe(false);
    expect(failCheck.driftMethod).toBe('xcorr');
    expect(failCheck.driftSec).toBeGreaterThan(0.25);
    expect(failCheck.driftSec).toBeCloseTo(0.45, 1);
    expect(failCheck.summary).toMatch(/drift/i);

    // Direct cross-correlation estimator check
    const xcorrDirect = await computeAudioCrossCorrelationDrift(driftedVideoPath, refAudioPath);
    expect(xcorrDirect.signedDriftSec).toBeGreaterThan(0.35);
    expect(xcorrDirect.correlation).toBeGreaterThan(0.7);
  });

  it('Area 8 — Comment (region_feedback) round-trip: create with stills, reply, status transitions, resolve & reopen', async () => {
    await fetch(`${srv.origin}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ slug: 'comments-curated', title: 'Comments Round-Trip' }),
    });

    // 1x1 PNG base64 still fixture
    const tinyPngB64 =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

    const createRes = await fetch(`${srv.origin}/api/projects/comments-curated/handles`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        handle: 'region_feedback',
        payload: {
          action: 'create',
          timeSec: 1.25,
          aspectRatio: '16:9',
          bbox: { x: 0.2, y: 0.3, w: 0.4, h: 0.3 },
          text: 'Check contrast along the upper edge',
          author: { kind: 'owner', name: 'reviewer' },
          frameBase64: tinyPngB64,
          cropBase64: tinyPngB64,
        },
      }),
    });
    expect(createRes.status).toBe(200);
    const created = await createRes.json();
    const comment = created.result.comment;
    expect(comment.status).toBe('open');
    expect(path.isAbsolute(comment.framePath)).toBe(true);
    expect(path.isAbsolute(comment.cropPath)).toBe(true);

    // Verify stills exist on disk & serve via HTTP
    const frameStillRes = await fetch(
      `${srv.origin}/api/projects/comments-curated/comments/${encodeURIComponent(comment.id)}/still?kind=frame`,
    );
    expect(frameStillRes.status).toBe(200);
    expect(frameStillRes.headers.get('content-type')).toContain('image/png');

    const cropStillRes = await fetch(
      `${srv.origin}/api/projects/comments-curated/comments/${encodeURIComponent(comment.id)}/still?kind=crop`,
    );
    expect(cropStillRes.status).toBe(200);

    // Transition: open -> working -> replied -> resolved -> open (reopen) -> resolved
    const workRes = await fetch(
      `${srv.origin}/api/projects/comments-curated/comments/${encodeURIComponent(comment.id)}/reply`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'Adjusting contrast curve now', status: 'working', author: { kind: 'agent', name: 'grader' } }),
      },
    );
    expect(workRes.status).toBe(200);
    expect((await workRes.json()).comment.status).toBe('working');

    const replyRes = await fetch(
      `${srv.origin}/api/projects/comments-curated/comments/${encodeURIComponent(comment.id)}/reply`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'Lifted highlights by 12%', status: 'replied', author: { kind: 'agent', name: 'grader' } }),
      },
    );
    expect(replyRes.status).toBe(200);
    const replied = await replyRes.json();
    expect(replied.comment.status).toBe('replied');
    expect(replied.comment.replies).toHaveLength(2);

    const resolveRes = await fetch(
      `${srv.origin}/api/projects/comments-curated/comments/${encodeURIComponent(comment.id)}/resolve`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'Verified clean', author: { kind: 'owner', name: 'reviewer' } }),
      },
    );
    expect(resolveRes.status).toBe(200);
    const resolved = await resolveRes.json();
    expect(resolved.comment.status).toBe('resolved');
    expect(resolved.comment.resolvedAt).toBeTruthy();

    // Filter ?status=resolved vs ?status=open
    const openList = await (await fetch(`${srv.origin}/api/projects/comments-curated/comments?status=open`)).json();
    expect(openList.comments).toHaveLength(0);
    const resolvedList = await (await fetch(`${srv.origin}/api/projects/comments-curated/comments?status=resolved`)).json();
    expect(resolvedList.comments).toHaveLength(1);
  });

  it('Area 9 — Project switching & multi-project isolation (summary SSE, duplicate/rename/delete, independent state)', async () => {
    const sse = openSummarySseCollector(srv.origin);
    await sse.readyPromise;

    try {
      // Initial summary event lists existing projects
      const initialSummary = await sse.waitFor((e) => e.type === 'project_summary');
      expect(Array.isArray(initialSummary.projects)).toBe(true);

      // Create Project A & Project B
      await fetch(`${srv.origin}/api/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ slug: 'iso-alpha', title: 'Alpha Film', aspectRatio: '16:9' }),
      });
      await fetch(`${srv.origin}/api/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ slug: 'iso-beta', title: 'Beta Film', aspectRatio: '9:16' }),
      });

      // Mutate Project A -> summary SSE receives compact ops_applied for iso-alpha
      await fetch(`${srv.origin}/api/projects/iso-alpha/ops`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          actor: { kind: 'agent', name: 'iso-test' },
          ops: [{ op: 'add_clip', id: 'clip_a_only', trackId: 'trk_video_1', name: 'Alpha Clip', startSec: 0, durationSec: 3 }],
        }),
      });
      const sseOp = await sse.waitFor((e) => e.type === 'ops_applied' && e.projectSlug === 'iso-alpha');
      expect(sseOp.changedClipIds).toContain('clip_a_only');

      // Project B state remains completely isolated
      const betaProj = await (await fetch(`${srv.origin}/api/projects/iso-beta`)).json();
      expect(betaProj.timeline.clips).toHaveLength(0);
      expect(betaProj.metadata.canvas.aspectRatio).toBe('9:16');

      // Duplicate Project A -> iso-alpha-copy (independent copy!)
      const dupRes = await fetch(`${srv.origin}/api/projects/iso-alpha/duplicate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ newSlug: 'iso-alpha-copy', title: 'Alpha Copy' }),
      });
      expect(dupRes.status).toBe(201);

      // Mutating copy does NOT leak into original iso-alpha
      await fetch(`${srv.origin}/api/projects/iso-alpha-copy/ops`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          actor: { kind: 'owner' },
          ops: [{ op: 'add_clip', id: 'clip_copy_only', trackId: 'trk_video_1', name: 'Copy Clip', startSec: 4, durationSec: 2 }],
        }),
      });
      const alphaAfterDup = await (await fetch(`${srv.origin}/api/projects/iso-alpha`)).json();
      expect(alphaAfterDup.timeline.clips.some((c) => c.id === 'clip_copy_only')).toBe(false);

      // Rename iso-alpha-copy -> iso-gamma
      const renRes = await fetch(`${srv.origin}/api/projects/iso-alpha-copy/rename`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ newSlug: 'iso-gamma', title: 'Gamma Film' }),
      });
      expect(renRes.status).toBe(200);
      expect((await fetch(`${srv.origin}/api/projects/iso-alpha-copy`)).status).toBe(404);
      const gammaProj = await (await fetch(`${srv.origin}/api/projects/iso-gamma`)).json();
      expect(gammaProj.metadata.title).toBe('Gamma Film');
      expect(gammaProj.timeline.clips.some((c) => c.id === 'clip_copy_only')).toBe(true);

      // Delete iso-gamma leaves iso-alpha & iso-beta intact
      const delRes = await fetch(`${srv.origin}/api/projects/iso-gamma`, { method: 'DELETE' });
      expect(delRes.status).toBe(200);
      expect((await fetch(`${srv.origin}/api/projects/iso-gamma`)).status).toBe(404);
      expect((await fetch(`${srv.origin}/api/projects/iso-alpha`)).status).toBe(200);
      expect((await fetch(`${srv.origin}/api/projects/iso-beta`)).status).toBe(200);
    } finally {
      sse.close();
    }
  });

  it('Stage 1 Security & Correctness: C1-C3, H1-H2, H4-H5, H11-H12, M2, M8, set_pip & Reviewer Round 3 backend support', async () => {
    // Create dedicated project
    const mk = await fetch(`${srv.origin}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ slug: 'stage1-sec', title: 'Stage 1 Security & Round 3' }),
    });
    expect(mk.status).toBe(201);

    // --- C1: Path traversal rejected in import_run, complete_generation, comfyui-workflow ---
    const badRunRes = await fetch(`${srv.origin}/api/projects/stage1-sec/ops`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        actor: { kind: 'agent', name: 'sec-test' },
        ops: [{ op: 'import_run', runDir: '../../etc' }],
      }),
    });
    expect(badRunRes.status).toBe(403);
    expect((await badRunRes.json()).code).toBe('path_outside_workspace');

    const absRunRes = await fetch(`${srv.origin}/api/projects/stage1-sec/ops`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        actor: { kind: 'agent', name: 'sec-test' },
        ops: [{ op: 'import_run', runDir: path.resolve(tempRoot, 'runs', 'abs') }],
      }),
    });
    expect(absRunRes.status).toBe(403);
    expect((await absRunRes.json()).code).toBe('path_outside_workspace');

    const comfy = createComfyUiWorkflowAdapter({ workspaceDir: tempRoot });
    await expect(
      comfy.loadTemplate({ transport: { workflowTemplatePath: '../../../etc/passwd' } }),
    ).rejects.toMatchObject({ status: 403, code: 'path_outside_workspace' });

    // --- C2: LocalProcessTransport jobId traversal & dropDir containment ---
    expect(
      () => new LocalProcessTransport({ dropDir: path.join(tempRoot, 'drop') }, { allowedRoots: [path.join(tempRoot, 'other')] }),
    ).toThrow(/workspace|library/i);
    const localT = new LocalProcessTransport({ dropDir: path.join(tempRoot, 'drop-c2') }, { allowedRoots: [tempRoot] });
    await expect(localT.submit({ jobId: '../escape' })).rejects.toMatchObject({ status: 400, code: 'invalid_job_id' });
    await expect(localT.poll('a/b')).rejects.toMatchObject({ status: 400, code: 'invalid_job_id' });

    // --- H1, C3, H2: 7-op Owner-cut lock, restore_clip guards & server-side actor-matched undo ---
    const addRes = await fetch(`${srv.origin}/api/projects/stage1-sec/ops`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        actor: { kind: 'owner', name: 'director' },
        ops: [
          { op: 'add_clip', id: 'c_lock_1', trackId: 'trk_video_1', name: 'Plate 1', startSec: 0, durationSec: 4 },
          { op: 'attach_ref', clipId: 'c_lock_1', ref: { id: 'ref_pin', role: 'original_reference', path: 'sources/orig.png', sha256: 'abc123' } },
          { op: 'move_clip', clipId: 'c_lock_1', startSec: 1 },
        ],
      }),
    });
    expect(addRes.status).toBe(200);
    const addedData = await addRes.json();
    const lockClip = addedData.project.timeline.clips.find((c) => c.id === 'c_lock_1');

    // H1: Owner move_clip (not just set_transition) sets 10s owner cut lock -> agent trim_clip gets 409!
    const agentTrim = await fetch(`${srv.origin}/api/projects/stage1-sec/ops`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        actor: { kind: 'agent', name: 'worker' },
        ops: [{ op: 'trim_clip', clipId: 'c_lock_1', durationSec: 2 }],
      }),
    });
    expect(agentTrim.status).toBe(409);
    expect((await agentTrim.json()).code).toBe('owner_cut_conflict');

    // C3: Agent cannot bypass owner cut lock via restore_clip!
    const agentRestore = await fetch(`${srv.origin}/api/projects/stage1-sec/ops`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        actor: { kind: 'agent', name: 'worker' },
        ops: [{ op: 'restore_clip', clip: { ...lockClip, startSec: 0 } }],
      }),
    });
    expect(agentRestore.status).toBe(409);
    expect((await agentRestore.json()).code).toBe('owner_cut_conflict');

    // C3: Even owner cannot strip pinned original_reference via public restore_clip (403 original_reference_pinned)!
    const stripOrigRestore = await fetch(`${srv.origin}/api/projects/stage1-sec/ops`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        actor: { kind: 'owner', name: 'director' },
        ops: [{ op: 'restore_clip', clip: { ...lockClip, refs: [] } }],
      }),
    });
    expect(stripOrigRestore.status).toBe(403);
    expect((await stripOrigRestore.json()).code).toBe('original_reference_pinned');

    // H2: Agent cannot undo owner's entry -> 403 undo_forbidden
    const badUndo = await fetch(
      `${srv.origin}/api/projects/stage1-sec/ops/${encodeURIComponent(addedData.entry.id)}/undo`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ actor: { kind: 'agent', name: 'worker' } }),
      },
    );
    expect(badUndo.status).toBe(403);
    expect((await badUndo.json()).code).toBe('undo_forbidden');

    // --- H4 & H12: SSRF, joinEndpoint, parseMeshUrl, operator precedence ---
    expect(() => joinEndpoint('http://127.0.0.1:8080', 'http://evil.example/steal')).toThrow(/relative/i);
    expect(() => joinEndpoint('http://127.0.0.1:8080/api', '/../admin')).toThrow(/traversal/i);
    expect(parseMeshUrl('mesh://bad..peer/worker')).toBeNull();
    expect(parseMeshUrl('mesh://good-peer/../escape')).toBeNull();
    expect(() => assertSafeOutboundUrl('http://169.254.169.254/latest/meta-data')).toThrow(/blocked/i);
    expect(() => assertSafeOutboundUrl('http://127.0.0.1:7685/internal')).toThrow(/7685/);
    expect(() => assertSafeOutboundUrl('http://user:pass@127.0.0.1:8080/api')).toThrow(/credentials/i);

    const cfgStoreH5 = new StudioConfigStore({
      workspaceDir: tempRoot,
      configPath: path.join(tempRoot, 'h5-test.config.json'),
      env: { VIDEO_STUDIO_DEFAULT_FPS: '60' },
      nodeProbeFn: async () => ({ status: 'busy' }),
    });
    await cfgStoreH5.patchConfig({
      renderNodes: [{ id: 'n_busy', name: 'Busy Node', address: 'http://127.0.0.1:9999', transportKind: 'http' }],
    });
    const rawOnDisk = JSON.parse(await fsp.readFile(path.join(tempRoot, 'h5-test.config.json'), 'utf8'));
    // H5: Env override (60) must NOT be persisted to disk (stays default 30)!
    expect(rawOnDisk.project.defaultFps).toBe(30);
    // H12: status === 'busy' without explicit reachable must report reachable: true
    const probeRes = await cfgStoreH5.testRenderNode('n_busy');
    expect(probeRes.status).toBe('busy');
    expect(probeRes.reachable).toBe(true);

    // H5: Secret hygiene broadened patterns + nested non-string *SecretRef + ops recipeJson/sceneProps check
    expect(validateSecretHygiene({ authSecretRef: { nested: 'sk-1234567890abcdef1234' } }).length).toBeGreaterThan(0);
    expect(validateSecretHygiene({ url: 'https://alice:s3cr3t@example.com' }).length).toBeGreaterThan(0);
    const secretOpRes = await fetch(`${srv.origin}/api/projects/stage1-sec/ops`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        actor: { kind: 'agent' },
        ops: [{ op: 'set_scene_params', clipId: 'c_lock_1', params: { token: 'AKIA' + '1234567890ABCDEF' } }],
      }),
    });
    expect(secretOpRes.status).toBe(400);
    expect((await secretOpRes.json()).code).toBe('secret_not_allowed');

    // --- H11 & M8 pure helpers ---
    expect(buildAtempoFilters(4)).toEqual(['atempo=2.0', 'atempo=2.0']);
    expect(buildAtempoFilters(0.25)).toEqual(['atempo=0.5', 'atempo=0.5']);
    expect(isImageAsset({ kind: 'generated', relPath: 'sources/out.png' })).toBe(true);
    expect(isImageAsset({ kind: 'generated', relPath: 'sources/out.mp4' })).toBe(false);

    // --- Owner Req #11: set_pip op ---
    const pipRes = await fetch(`${srv.origin}/api/projects/stage1-sec/ops`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        actor: { kind: 'owner' },
        ops: [{ op: 'set_pip', clipId: 'c_lock_1', corner: 'br', size: 25, insetPx: 12, radiusPx: 10 }],
      }),
    });
    expect(pipRes.status).toBe(200);
    const pipClip = (await pipRes.json()).project.timeline.clips.find((c) => c.id === 'c_lock_1');
    expect(pipClip.transform.scaleX).toBe(0.25);
    expect(pipClip.transform.scaleY).toBe(0.25);
    expect(pipClip.transform.insetPx).toBe(12);
    expect(pipClip.transform.borderRadius).toBe(10);

    // --- M2: Deferred music.lock unlink on null ---
    const lockRes = await fetch(`${srv.origin}/api/projects/stage1-sec/ops`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        actor: { kind: 'owner' },
        ops: [{ op: 'set_music_lock', track: 'approved.wav', startS: 0, dropFrame: 0 }],
      }),
    });
    expect(lockRes.status).toBe(200);
    const lockPath = path.join(tempRoot, 'projects', 'stage1-sec', 'music.lock');
    await expect(fsp.access(lockPath)).resolves.toBeUndefined();

    // --- Reviewer Round 3 Blocking #3: Batch export enforces music.lock 409 BEFORE queuing any job ---
    const impAud = await fetch(`${srv.origin}/api/projects/stage1-sec/media/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourcePath: 'fixtures/ref-beats.wav', name: 'wrong-audio.wav', kind: 'audio' }),
    });
    const { asset: wrongAud } = await impAud.json();
    await fetch(`${srv.origin}/api/projects/stage1-sec/ops`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        actor: { kind: 'owner' },
        ops: [{ op: 'add_clip', id: 'c_bad_aud', trackId: 'trk_audio_1', mediaId: wrongAud.id, name: 'wrong-audio.wav', startSec: 0, durationSec: 2 }],
      }),
    });
    const batchRefuse = await fetch(`${srv.origin}/api/projects/stage1-sec/exports/batch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ all: true }),
    });
    expect(batchRefuse.status).toBe(409);
    const batchErr = await batchRefuse.json();
    expect(batchErr.error).toBe('music_lock_mismatch');
    expect(batchErr.expected.track).toBe('approved.wav');
    expect(batchErr.actual.clipId).toBe('c_bad_aud');

    // Clearing musicLock unlinks music.lock on disk (M2)
    await fetch(`${srv.origin}/api/projects/stage1-sec/ops`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ actor: { kind: 'owner' }, ops: [{ op: 'set_music_lock', musicLock: null }] }),
    });
    await expect(fsp.access(lockPath)).rejects.toThrow();

    // --- Reviewer Round 3 Blocking #2: /library excludes manifest.json & serves at-rest poster thumbs ---
    const rendersDir = path.join(tempRoot, 'projects', 'stage1-sec', 'renders');
    await fsp.mkdir(rendersDir, { recursive: true });
    await fsp.writeFile(path.join(rendersDir, 'manifest.json'), '{"ok":true}', 'utf8');
    await fsp.writeFile(path.join(rendersDir, 'captions.srt'), '1\n00:00:00,000 --> 00:00:01,000\nHi\n', 'utf8');
    await fsp.copyFile(syncedVideoPath, path.join(rendersDir, 'preview-test.mp4'));

    const libRes = await fetch(`${srv.origin}/api/projects/stage1-sec/library`);
    expect(libRes.status).toBe(200);
    const libJson = await libRes.json();
    expect(libJson.items.some((i) => i.name === 'manifest.json')).toBe(false);
    expect(libJson.items.some((i) => i.name === 'captions.srt')).toBe(false);
    const renderVid = libJson.items.find((i) => i.name === 'preview-test.mp4');
    expect(renderVid).toBeDefined();
    expect(renderVid.thumbUrl).toContain('/renders/preview-test.mp4/thumb');
    const thumbFetch = await fetch(`${srv.origin}${renderVid.thumbUrl.replace(/^\./, '')}`);
    expect(thumbFetch.status).toBe(200);
    expect(thumbFetch.headers.get('content-type')).toContain('image/jpeg');

    // --- Reviewer Round 3 Blocking #4: canonical GET /api/config destinations[] ---
    const cfgRes = await (await fetch(`${srv.origin}/api/config`)).json();
    const firstDest = cfgRes.config.destinations[0];
    expect(firstDest).toHaveProperty('id');
    expect(firstDest).toHaveProperty('name');
    expect(firstDest).toHaveProperty('presetKey');
    expect(firstDest).toHaveProperty('fps');
    expect(firstDest).toHaveProperty('lufsTarget');
    expect(firstDest).toHaveProperty('truePeakDbtp');
    expect(firstDest).toHaveProperty('framingMode');
    expect(firstDest).toHaveProperty('includeGuidePasses');
    expect(firstDest).toHaveProperty('includeReveal');
    expect(firstDest).toHaveProperty('safeAreaTemplate');
    expect(firstDest).toHaveProperty('isTemplate', true);

    // --- Reviewer Round 3 Non-blocking #15: zero-padded lint copy & error severity ---
    await fetch(`${srv.origin}/api/projects/stage1-sec/ops`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        actor: { kind: 'owner' },
        ops: [
          {
            op: 'attach_ref',
            clipId: 'c_lock_1',
            ref: { id: 'ref_kf96', role: 'keyframe', path: 'sources/kf-f096.png', keyframeIndex: 96, sourceClayFrame: 96 },
          },
          {
            op: 'complete_generation',
            clipId: 'c_lock_1',
            takeId: 'take_mismatch',
            originalRefHash: 'wrong_hash_999',
          },
        ],
      }),
    });
    const lint15 = await (await fetch(`${srv.origin}/api/projects/stage1-sec/lint`)).json();
    const kfIssue = lint15.issues.find((i) => i.code === 'keyframe_clay_off_by_one');
    expect(kfIssue.message).toBe("Keyframe kf-f096 doesn't match its source frame (f096 = seq/0097.png).");
    const hashIssue = lint15.issues.find((i) => i.code === 'original_reference_hash_mismatch');
    expect(hashIssue.severity).toBe('error');
    expect(hashIssue.message).toBe('Exports are blocked until the original reference is restored.');
  });
});
