import fsp from 'node:fs/promises';
import path from 'node:path';
import { expect, it } from 'vitest';
import { probeMediaFile } from './media.mjs';
import {
  buildAspectFramingFilters,
  buildDiagonalClayRevealFilter,
  buildLoudnormFilter,
  buildReelsBlurredFillFilter,
} from './exporter.mjs';
import { createComfyUiWorkflowAdapter } from './adapters/comfyui-workflow.mjs';
import { createHttpJobQueueAdapter } from './adapters/http-job-queue.mjs';

export function registerServerOperationCases({ getContext, openSseCollector }) {
  it('supports M2 Ops API (core, blends, generations, Clip Lab, 409 conflicts, 10s owner cut rule, undo/log, duplicate/rename/lease, summary SSE)', async () => {
    const { tempRoot, srv } = getContext();
    // 1. Machine-readable /api/schema
    const schemaRes = await fetch(`${srv.origin}/api/schema`);
    expect(schemaRes.status).toBe(200);
    const schemaJson = await schemaRes.json();
    expect(schemaJson.project).toBeDefined();
    expect(schemaJson.ops).toBeDefined();
    expect(schemaJson.sceneJson).toBeDefined();
    expect(schemaJson.regionFeedback).toBeDefined();
    expect(schemaJson.generation).toBeDefined();
    expect(schemaJson.exportCamera).toBeDefined();
    expect(schemaJson.supportedOps.length).toBeGreaterThanOrEqual(30);

    // 2. Create project + open summary SSE stream
    const createRes = await fetch(`${srv.origin}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ slug: 'm2-ops-demo', title: 'M2 Ops Demo' }),
    });
    expect(createRes.status).toBe(201);

    // Open summary SSE and verify initial project_summary
    const summaryController = new AbortController();
    const summaryRes = await fetch(`${srv.origin}/api/events?scope=summary`, {
      signal: summaryController.signal,
      headers: { Accept: 'text/event-stream' },
    });
    expect(summaryRes.status).toBe(200);
    const summaryReader = summaryRes.body.getReader();
    const dec = new TextDecoder();
    let summaryText = '';
    for (let i = 0; i < 4 && !summaryText.includes('project_summary'); i++) {
      const { value, done } = await summaryReader.read();
      if (done) break;
      summaryText += dec.decode(value, { stream: true });
    }
    summaryController.abort();
    expect(summaryText).toContain('project_summary');

    // 3. Apply batch of core + blend + generation + Clip Lab ops
    const sse = openSseCollector(srv.origin);
    await sse.readyPromise;
    try {
      const opsEvtPromise = sse.waitFor(
        (e) => e.type === 'ops_applied' && e.projectSlug === 'm2-ops-demo',
      );
      const batch1Res = await fetch(`${srv.origin}/api/projects/m2-ops-demo/ops`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          expectedRevision: 0,
          actor: { kind: 'agent', name: 'backend-agent', tab: 'tab_1', task: 'task_m2' },
          ops: [
            { op: 'add_clip', id: 'clip_lower', trackId: 'trk_video_1', name: 'Lower Clip', startSec: 0, durationSec: 6 },
            { op: 'add_clip', id: 'clip_upper', trackId: 'trk_overlay_1', name: 'Upper Clip', startSec: 2, durationSec: 4 },
            { op: 'set_blend_mode', clipId: 'clip_upper', blendMode: 'screen' },
            { op: 'set_blend_region', upperClipId: 'clip_upper', lowerClipId: 'clip_lower', duration: 1.5, curve: 'easeInOut', align: 'start' },
            { op: 'add_generation', id: 'gen_01', clipId: 'clip_gen_01', name: 'Clay Gen', nodeName: 'node-alpha', gpuLabel: 'GPU-24GB', seed: 42, cfg: 7.5, union: 0.85, durationSec: 4 },
            { op: 'set_music_lock', track: 'domios-beat.wav', startS: 0, dropFrame: 24, fps: 24 },
            { op: 'set_beat_grid', bpm: 120, fps: 24, beats: [0, 12, 24, 36] },
            { op: 'set_reveal', clipId: 'clip_gen_01', reveal: { enabled: true, startFrame: 12, endFrame: 36, direction: 'se', angleDeg: 25 } },
            { op: 'set_shot_card', clipId: 'clip_gen_01', shotCard: { idea: 'Clay to neon reveal', version: 'v2', stage: 'render', ownerAgent: 'worker-a' } },
          ],
        }),
      });
      expect(batch1Res.status).toBe(200);
      const batch1 = await batch1Res.json();
      expect(batch1.ok).toBe(true);
      expect(batch1.previousRevision).toBe(0);
      expect(batch1.revision).toBe(1);
      expect(batch1.entry.actor.name).toBe('backend-agent');
      const upperClip = batch1.project.timeline.clips.find((c) => c.id === 'clip_upper');
      expect(upperClip.blendMode).toBe('screen');
      expect(upperClip.blendRegion.generatedKeyIds.length).toBe(2);
      expect(upperClip.keyframes.filter((k) => k.property === 'opacity').length).toBe(2);

      const opsEvt = await opsEvtPromise;
      expect(opsEvt.revision).toBe(1);
      expect(opsEvt.changedClipIds).toContain('clip_upper');

      // 4. Stale expectedRevision returns 409 revision_conflict
      const staleRes = await fetch(`${srv.origin}/api/projects/m2-ops-demo/ops`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          expectedRevision: 0,
          actor: { kind: 'agent', name: 'backend-agent' },
          ops: [{ op: 'add_marker', timeSec: 1.0, label: 'Stale' }],
        }),
      });
      expect(staleRes.status).toBe(409);
      const staleJson = await staleRes.json();
      expect(staleJson.error).toBe('revision_conflict');
      expect(staleJson.currentRevision).toBe(1);
      expect(staleJson.expectedRevision).toBe(0);

      // 5. Owner 10-second Cut Conflict Rule (Design Review Resolution #8)
      const ownerTransRes = await fetch(`${srv.origin}/api/projects/m2-ops-demo/ops`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          actor: { kind: 'owner', name: 'owner' },
          ops: [
            {
              op: 'set_transition',
              clipId: 'clip_lower',
              edge: 'in',
              transition: { type: 'crossfade', durationSec: 0.4, easing: 'easeInOut' },
            },
          ],
        }),
      });
      expect(ownerTransRes.status).toBe(200);

      const agentCutConflictRes = await fetch(`${srv.origin}/api/projects/m2-ops-demo/ops`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          actor: { kind: 'agent', name: 'backend-agent' },
          ops: [{ op: 'move_clip', clipId: 'clip_lower', startSec: 1.0 }],
        }),
      });
      expect(agentCutConflictRes.status).toBe(409);
      const cutConflictJson = await agentCutConflictRes.json();
      expect(cutConflictJson.code).toBe('owner_cut_conflict');
      expect(cutConflictJson.error).toMatch(/cut recently edited by owner/i);

      // Non-cut-conflicting op by agent still succeeds!
      const nonConflictingRes = await fetch(`${srv.origin}/api/projects/m2-ops-demo/ops`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          actor: { kind: 'agent', name: 'backend-agent' },
          ops: [{ op: 'add_marker', id: 'm_1', timeSec: 2.5, label: 'Beat Drop' }],
        }),
      });
      expect(nonConflictingRes.status).toBe(200);
      const markerApplied = await nonConflictingRes.json();

      // 6. Log & Undo
      const logRes = await fetch(`${srv.origin}/api/projects/m2-ops-demo/log`);
      expect(logRes.status).toBe(200);
      const logJson = await logRes.json();
      expect(logJson.entries.length).toBeGreaterThanOrEqual(3);

      const undoRes = await fetch(
        `${srv.origin}/api/projects/m2-ops-demo/ops/${markerApplied.entry.id}/undo`,
        { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' },
      );
      expect(undoRes.status).toBe(200);
      const undone = await undoRes.json();
      expect((undone.project.markers || []).some((m) => m.id === 'm_1')).toBe(false);

      // 7. Pinned original_reference immutability (403) + keyframe off-by-one lint check + /clips/:id/generation absolute paths
      const refRes = await fetch(`${srv.origin}/api/projects/m2-ops-demo/ops`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          actor: { kind: 'agent', name: 'worker-a' },
          ops: [
            { op: 'attach_ref', clipId: 'clip_gen_01', ref: { id: 'ref_orig', role: 'original_reference', path: 'sources/original_ref.png', sha256: 'sha256_canonical_001' } },
            { op: 'attach_ref', clipId: 'clip_gen_01', ref: { id: 'ref_kf_bad', role: 'keyframe', path: 'sources/kf-f005.png', keyframeIndex: 5, sourceClayFrame: 5, sobelFrameIndex: 5 } },
          ],
        }),
      });
      expect(refRes.status).toBe(200);

      // Substituting pinned original_reference must fail with HTTP 403 { error: 'original_reference_pinned' }
      const subOrigRes = await fetch(`${srv.origin}/api/projects/m2-ops-demo/ops`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          actor: { kind: 'agent', name: 'rogue' },
          ops: [
            { op: 'attach_ref', clipId: 'clip_gen_01', ref: { role: 'original_reference', path: 'sources/fake_ref.png' } },
          ],
        }),
      });
      expect(subOrigRes.status).toBe(403);
      const subOrigJson = await subOrigRes.json();
      expect(subOrigJson.error).toBe('original_reference_pinned');

      // Removing pinned original_reference must ALSO fail with HTTP 403 { error: 'original_reference_pinned' }
      const rmOrigRes = await fetch(`${srv.origin}/api/projects/m2-ops-demo/ops`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          actor: { kind: 'agent', name: 'rogue' },
          ops: [{ op: 'remove_ref', clipId: 'clip_gen_01', refId: 'ref_orig', force: true }],
        }),
      });
      expect(rmOrigRes.status).toBe(403);
      expect((await rmOrigRes.json()).error).toBe('original_reference_pinned');

      // GET /clips/:id/generation resolves refs[].path to absolute paths
      const genGetRes = await fetch(`${srv.origin}/api/projects/m2-ops-demo/clips/clip_gen_01/generation`);
      expect(genGetRes.status).toBe(200);
      const genGet = await genGetRes.json();
      expect(path.isAbsolute(genGet.generation.refs[0].path)).toBe(true);

      // GET /lint flags keyframe_clay_off_by_one, sobel_frame_off_by_one, and pending_generation
      const lintRes = await fetch(`${srv.origin}/api/projects/m2-ops-demo/lint`);
      expect(lintRes.status).toBe(200);
      const lintJson = await lintRes.json();
      expect(lintJson.issues.some((i) => i.code === 'keyframe_clay_off_by_one')).toBe(true);
      expect(lintJson.issues.some((i) => i.code === 'sobel_frame_off_by_one')).toBe(true);
      expect(lintJson.issues.some((i) => i.code === 'pending_generation')).toBe(true);

      // 8. Unified /library?kind=&q= with usages[]
      const libRes = await fetch(`${srv.origin}/api/projects/m2-ops-demo/library?kind=reference&q=original_ref`);
      expect(libRes.status).toBe(200);
      const libJson = await libRes.json();
      expect(libJson.items.length).toBeGreaterThanOrEqual(1);
      expect(libJson.items[0].usages[0].clipId).toBe('clip_gen_01');

      // 9. Comments API (idempotent ULID, absolute paths, reply 140-char shortReply, resolve, reopen, top-level aliases)
      const cCreateRes = await fetch(`${srv.origin}/api/projects/m2-ops-demo/comments`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: '01ARZ3NDEKTSV4RRFFQ69G5FAV',
          timeSec: 1.2,
          bbox: { x: 0.1, y: 0.2, w: 0.3, h: 0.2 },
          text: 'Tighten headline kerning',
        }),
      });
      expect(cCreateRes.status).toBe(201);
      const cCreated = await cCreateRes.json();
      expect(path.isAbsolute(cCreated.comment.framePath)).toBe(true);
      expect(path.isAbsolute(cCreated.comment.cropPath)).toBe(true);

      // Idempotent retry returns 200 without duplicating
      const cDupRes = await fetch(`${srv.origin}/api/projects/m2-ops-demo/comments`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: '01ARZ3NDEKTSV4RRFFQ69G5FAV',
          timeSec: 1.2,
          text: 'Tighten headline kerning',
        }),
      });
      expect(cDupRes.status).toBe(200);
      expect((await cDupRes.json()).idempotent).toBe(true);

      const stillRes = await fetch(
        `${srv.origin}/api/projects/m2-ops-demo/comments/01ARZ3NDEKTSV4RRFFQ69G5FAV/still?kind=crop`,
      );
      expect(stillRes.status).toBe(200);
      expect(stillRes.headers.get('content-type')).toContain('image/png');

      // Top-level alias reply + resolve
      const longReply = 'A'.repeat(180);
      const aliasReplyRes = await fetch(`${srv.origin}/api/comments/01ARZ3NDEKTSV4RRFFQ69G5FAV/reply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: longReply, status: 'working' }),
      });
      expect(aliasReplyRes.status).toBe(200);
      const aliasReply = await aliasReplyRes.json();
      expect(aliasReply.reply.shortReply.length).toBe(140);

      const aliasResolveRes = await fetch(`${srv.origin}/api/comments/01ARZ3NDEKTSV4RRFFQ69G5FAV/resolve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'Adjusted tracking.' }),
      });
      expect(aliasResolveRes.status).toBe(200);
      expect((await aliasResolveRes.json()).comment.status).toBe('resolved');

      // 10. Duplicate, Rename & Lease
      const dupProjRes = await fetch(`${srv.origin}/api/projects/m2-ops-demo/duplicate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ newSlug: 'm2-ops-copy', title: 'M2 Ops Copy' }),
      });
      expect(dupProjRes.status).toBe(201);

      const renameRes = await fetch(`${srv.origin}/api/projects/m2-ops-copy/rename`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'M2 Ops Renamed' }),
      });
      expect(renameRes.status).toBe(200);
      expect((await renameRes.json()).project.metadata.title).toBe('M2 Ops Renamed');

      const leaseRes = await fetch(`${srv.origin}/api/projects/m2-ops-demo/lease`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ holder: { kind: 'agent', name: 'backend-agent', tab: 'tab_a' }, ttlSec: 60 }),
      });
      expect(leaseRes.status).toBe(200);
      const leaseConflict = await fetch(`${srv.origin}/api/projects/m2-ops-demo/lease`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ holder: { kind: 'agent', name: 'other', tab: 'tab_b' }, ttlSec: 60 }),
      });
      expect(leaseConflict.status).toBe(409);
      const leaseDel = await fetch(`${srv.origin}/api/projects/m2-ops-demo/lease`, { method: 'DELETE' });
      expect(leaseDel.status).toBe(200);

      // 11. Frame PNG & 540p Preview MP4 & Export Camera
      const frameRes = await fetch(`${srv.origin}/api/projects/m2-ops-demo/frame?t=1.0&aspect=9:16`);
      expect(frameRes.status).toBe(200);
      expect(frameRes.headers.get('content-type')).toContain('image/png');
      const frameBuf = Buffer.from(await frameRes.arrayBuffer());
      expect(frameBuf[0]).toBe(0x89);
      expect(frameBuf[1]).toBe(0x50);

      const previewRes = await fetch(`${srv.origin}/api/projects/m2-ops-demo/render/preview`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ startSec: 0, endSec: 0.4, fps: 24, wait: true }),
      });
      expect(previewRes.status).toBe(200);
      const previewJson = await previewRes.json();
      expect(previewJson.job.status).toBe('completed');
      expect(previewJson.job.preset).toBe('preview_540p');

      // Camera export via Playwright on a scene with window.__vs.getCamera
      const camSceneDir = path.join(tempRoot, 'film', 'scenes', 'cam-orbit');
      await fsp.mkdir(camSceneDir, { recursive: true });
      await fsp.writeFile(
        path.join(camSceneDir, 'index.html'),
        `<!doctype html><html><body><script>
          window.render = function(t) { window.__t = t; };
          window.__vs = {
            seek: (t) => window.render(t),
            setParams: () => {},
            getCamera: (t) => ({ position: [Math.sin(t)*5, 1, Math.cos(t)*5], target: [0,0,0], up: [0,1,0], fov: 45, aspect: 16/9, near: 0.1, far: 100 })
          };
        </script></body></html>`,
        'utf8',
      );
      await fetch(`${srv.origin}/api/projects/m2-ops-demo/media/import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sourcePath: 'film/scenes/cam-orbit/index.html', name: 'Cam Orbit' }),
      });
      const camRes = await fetch(`${srv.origin}/api/projects/m2-ops-demo/scenes/cam-orbit/export-camera`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tIn: 0, tOut: 0.25, fps: 12, depth: true, normals: true }),
      });
      expect(camRes.status).toBe(200);
      const camJson = await camRes.json();
      expect(camJson.camera.nativeCamera).toBe(true);
      expect(camJson.camera.frames.length).toBeGreaterThanOrEqual(3);
      expect(path.isAbsolute(camJson.path)).toBe(true);
    } finally {
      sse.close();
    }
  }, 90_000);

  it('supports Studio Config (studio.config.json, secret hygiene, immutable templates, node test) and Model-Agnostic Engine Adapter Manifests + fake transports', async () => {
    const { tempRoot, srv } = getContext();
    // 1. GET /api/schema exposes studioConfig & engineAdapterManifest
    const schemaRes = await fetch(`${srv.origin}/api/schema`);
    expect(schemaRes.status).toBe(200);
    const schemaJson = await schemaRes.json();
    expect(schemaJson.studioConfig).toBeDefined();
    expect(schemaJson.engineAdapterManifest).toBeDefined();
    expect(schemaJson.supportedOps).toContain('set_drop');
    expect(schemaJson.supportedOps).toContain('set_active_take');
    expect(schemaJson.supportedOps).toContain('set_framing');

    // 2. GET /api/config returns defaults with built-in immutable destination templates (ZERO startup network calls)
    const cfgRes = await fetch(`${srv.origin}/api/config`);
    expect(cfgRes.status).toBe(200);
    const cfgJson = await cfgRes.json();
    expect(cfgJson.config.project.defaultFps).toBe(30);
    expect(cfgJson.config.renderNodes).toEqual([]);
    expect(cfgJson.config.destinations.some((d) => d.id === 'reply_4x5' && d.targetLufs === -16 && d.template === true)).toBe(true);
    expect(cfgJson.config.destinations.some((d) => d.id === 'reels_9x16' && d.blurredFill === true && d.targetLufs === -14)).toBe(true);
    expect(cfgJson.config.destinations.some((d) => d.id === 'threads_9x16' && d.safeZone?.centered4x5 === true)).toBe(true);

    // 3. Rejects raw secrets in PATCH /api/config
    const rawSecretRes = await fetch(`${srv.origin}/api/config`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        renderNodes: [{ id: 'n1', name: 'Node 1', address: 'http://127.0.0.1:9999', apiKey: 'raw-secret-123' }],
      }),
    });
    expect(rawSecretRes.status).toBe(400);

    // 4. Rejects mutating immutable destination templates (403)
    const mutatedDestinations = structuredClone(cfgJson.config.destinations).map((d) =>
      d.id === 'reply_4x5' ? { ...d, targetLufs: -10 } : d,
    );
    const mutateTplRes = await fetch(`${srv.origin}/api/config`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ destinations: mutatedDestinations }),
    });
    expect(mutateTplRes.status).toBe(403);

    // 5. Duplicating a template with a new id + adding node with "Uses secret ..." succeeds and persists to studio.config.json
    const customDestinations = [
      ...cfgJson.config.destinations,
      {
        ...cfgJson.config.destinations.find((d) => d.id === 'reply_4x5'),
        id: 'custom_4x5_v2',
        name: 'Custom 4:5 Feed',
        template: false,
      },
    ];
    const patchRes = await fetch(`${srv.origin}/api/config`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        project: { defaultFps: 24 },
        libraries: [{ id: 'lib_stock', name: 'Stock Library', root: './fixtures', readOnly: true, importMode: 'copy' }],
        renderNodes: [
          {
            id: 'node_offline',
            name: 'Synthetic Node',
            address: 'http://127.0.0.1:1',
            engines: ['prism-oddity'],
            concurrency: 2,
            gpuLabel: 'SynthGPU 24GB',
            status: 'not_tested',
            authSecretRef: 'Uses secret NODE_TOKEN',
          },
        ],
        gates: [{ id: 'gate_qa', name: 'Visual Gate', stage: 'review', verdictWords: ['Pass', 'Fail'], blocks: 'export' }],
        destinations: customDestinations,
      }),
    });
    expect(patchRes.status).toBe(200);
    const patched = await patchRes.json();
    expect(patched.config.project.defaultFps).toBe(24);
    expect(patched.config.destinations.some((d) => d.id === 'custom_4x5_v2')).toBe(true);

    // 6. POST /api/config/nodes/:id/test returns safe 1-sentence offline check
    const nodeTestRes = await fetch(`${srv.origin}/api/config/nodes/node_offline/test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(nodeTestRes.status).toBe(200);
    const nodeTest = await nodeTestRes.json();
    expect(nodeTest.status).toBe('offline');
    expect(nodeTest.reachable).toBe(false);
    expect(nodeTest.message).toMatch(/Synthetic Node/);
    expect(nodeTest.message).not.toContain('\n');

    // 7. POST /api/engines/validate returns RFC 6901 JSON-pointer errors on invalid manifest
    const invalidManifest = {
      id: 'bad_engine',
      name: 'Broken Engine',
      version: '1.0.0',
      inputs: [{ id: 'slot_a', kind: 'reference_image', role: 'original_reference' }],
      parameters: [
        { id: 'bad_enum', type: 'enum', default: 'invalid_choice', options: ['alpha', 'beta'] },
        { id: 'bad_range', type: 'number', default: 10, min: 5, max: 2 },
      ],
      outputs: { kind: 'video' },
      transport: { kind: 'http-job-queue' },
    };
    const valBadRes = await fetch(`${srv.origin}/api/engines/validate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(invalidManifest),
    });
    expect(valBadRes.status).toBe(200);
    const valBad = await valBadRes.json();
    expect(valBad.valid).toBe(false);
    expect(valBad.errors.some((e) => e.pointer === '/parameters/0/default')).toBe(true);
    expect(valBad.errors.some((e) => e.pointer === '/parameters/1/min')).toBe(true);

    // 8. Register a synthetic adapter manifest with unusual slots & params + recipes
    const weirdManifest = {
      id: 'prism-oddity',
      name: 'Prism Oddity Synthetic Engine',
      version: '2.3.0',
      inputs: [
        { id: 'hero_ref', kind: 'reference_image', role: 'original_reference', cardinality: 'single', required: true },
        { id: 'guide_strip', kind: 'structure_video', role: 'guide_pass', cardinality: 'single', required: false },
        { id: 'anchor_frames', kind: 'keyframes', role: 'keyframe', cardinality: 'multiple', required: false },
        { id: 'beat_bed', kind: 'audio', role: 'audio', cardinality: 'single', required: false },
        { id: 'direction_text', kind: 'prompt_block', role: 'prompt', cardinality: 'single', required: true },
      ],
      parameters: [
        { id: 'prism_dispersion', type: 'number', default: 0.42, min: 0, max: 1, step: 0.01, unit: 'idx' },
        { id: 'harmonic_mode', type: 'enum', default: 'crystalline', options: ['crystalline', 'matte', 'velvet'] },
        { id: 'substeps', type: 'integer', default: 12, min: 4, max: 64, step: 4 },
      ],
      outputs: { kind: 'video', mimeTypes: ['video/mp4'] },
      capabilities: { progress: true, eta: true, thumbnail: true, cancel: true },
      transport: {
        kind: 'comfyui-workflow',
        submitPath: '/prompt',
        statusPath: '/history/{id}',
        cancelPath: '/interrupt',
        fieldMappings: {
          'inputs.hero_ref': ['1', 'inputs', 'image'],
          'params.prism_dispersion': ['2', 'inputs', 'dispersion'],
        },
      },
      recipes: [{ id: 'base-prism', name: 'Base Prism', params: { prism_dispersion: 0.55, harmonic_mode: 'velvet' } }],
    };

    const addEngRes = await fetch(`${srv.origin}/api/engines`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(weirdManifest),
    });
    expect(addEngRes.status).toBe(201);

    const listEngRes = await fetch(`${srv.origin}/api/engines`);
    const listEng = await listEngRes.json();
    expect(listEng.engines.some((e) => e.id === 'prism-oddity')).toBe(true);

    const addRecipeRes = await fetch(`${srv.origin}/api/engines/prism-oddity/recipes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'hero-gloss', name: 'Hero Gloss', params: { substeps: 32 } }),
    });
    expect(addRecipeRes.status).toBe(201);
    const listRecRes = await fetch(`${srv.origin}/api/engines/prism-oddity/recipes`);
    expect((await listRecRes.json()).recipes.length).toBe(2);

    // 9. Test ComfyUI & HTTP Job Queue adapters with fake transports (success + unreachable -> waiting_for_node)
    const fakeComfyFetch = async (url, init) => {
      if (String(url).endsWith('/prompt')) {
        const body = JSON.parse(init.body);
        expect(body.prompt['1'].inputs.image).toBe('sources/ref.png');
        expect(body.prompt['2'].inputs.dispersion).toBe(0.65);
        return new Response(JSON.stringify({ prompt_id: 'p_123', number: 1 }), { status: 200 });
      }
      if (String(url).includes('/history/p_123')) {
        return new Response(
          JSON.stringify({ p_123: { status: { completed: true }, outputs: { '9': { videos: [{ filename: 'out.mp4' }] } } } }),
          { status: 200 },
        );
      }
      return new Response('{}', { status: 200 });
    };
    const comfy = createComfyUiWorkflowAdapter({ fetchImpl: fakeComfyFetch });
    const subOk = await comfy.submit({
      manifest: weirdManifest,
      node: { id: 'n1', name: 'FakeNode', address: 'http://fake.local' },
      inputs: { hero_ref: 'sources/ref.png' },
      params: { prism_dispersion: 0.65 },
      workflowTemplate: { '1': { inputs: {} }, '2': { inputs: {} } },
    });
    expect(subOk.ok).toBe(true);
    expect(subOk.remoteJobId).toBe('p_123');
    const pollOk = await comfy.poll({
      manifest: weirdManifest,
      node: { id: 'n1', name: 'FakeNode', address: 'http://fake.local' },
      remoteJobId: 'p_123',
    });
    expect(pollOk.status).toBe('done');
    expect(pollOk.outputs[0].filename).toBe('out.mp4');

    const unreachableFetch = async () => {
      const err = new Error('connect ECONNREFUSED');
      err.code = 'ECONNREFUSED';
      throw err;
    };
    const comfyOffline = createComfyUiWorkflowAdapter({ fetchImpl: unreachableFetch });
    const waitRes1 = await comfyOffline.submit({
      manifest: weirdManifest,
      node: { id: 'n2', name: 'OfflineNode', address: 'http://offline.local' },
      inputs: {},
      params: {},
    });
    expect(waitRes1.status).toBe('waiting_for_node');

    const httpQueueOffline = createHttpJobQueueAdapter({ fetchImpl: unreachableFetch });
    const waitRes2 = await httpQueueOffline.submit({
      manifest: { ...weirdManifest, transport: { kind: 'http-job-queue', submitPath: '/jobs' } },
      node: { id: 'n2', name: 'OfflineNode', address: 'http://offline.local' },
      inputs: {},
      params: {},
    });
    expect(waitRes2.status).toBe('waiting_for_node');
  });

  it('enforces Design Review ops (set_drop, set_active_take, stale_version 409, original_reference hash mismatch block) and M7 finish exports, batch export, FPS down-convert & audio verification', async () => {
    const { tempRoot, srv } = getContext();
    // 1. Unit assertions on M7 FFmpeg filter builders
    expect(buildLoudnormFilter('hero_16x9_master')).toContain('loudnorm=I=-14:TP=-1');
    expect(buildLoudnormFilter('youtube_16x9_4k')).toContain('loudnorm=I=-14:TP=-1');
    expect(buildLoudnormFilter('short_9x16_cut')).toContain('loudnorm=I=-14:TP=-1');
    expect(buildLoudnormFilter('square_1x1')).toContain('loudnorm=I=-14:TP=-1');
    expect(buildLoudnormFilter('threads_9x16')).toContain('loudnorm=I=-14:TP=-1');
    expect(buildLoudnormFilter('instagram_4x5_feed')).toContain('loudnorm=I=-16:TP=-1');

    const framingFilters = buildAspectFramingFilters({
      targetW: 1080,
      targetH: 1350,
      framing: { x: 0.25, y: -0.1, scale: 1.2 },
    });
    expect(framingFilters[0]).toContain('flags=lanczos');
    expect(framingFilters[1]).toContain('crop=1080:1350');

    const reelsFilter = buildReelsBlurredFillFilter('v4x5', 'vout');
    expect(reelsFilter).toContain('boxblur=');
    expect(reelsFilter).toContain('overlay=x=0:y=285');

    const revealSe = buildDiagonalClayRevealFilter({ startFrame: 4, lengthFrames: 12, direction: 'se' });
    const revealSw = buildDiagonalClayRevealFilter({ startFrame: 4, lengthFrames: 12, direction: 'sw' });
    expect(revealSe).toContain('clip((N-4)/12,0,1)');
    expect(revealSw).toContain('(W-X)/W');

    // 2. Create 60fps project to test integer-ratio down-convert (60->30 ok, 60->24 refused) + crossfades + music ducking + set_drop + takes
    const createRes = await fetch(`${srv.origin}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ slug: 'm7-finish-demo', title: 'M7 Finish Demo', fps: 60, aspectRatio: '4:5' }),
    });
    expect(createRes.status).toBe(201);

    const vidImport = await fetch(`${srv.origin}/api/projects/m7-finish-demo/media/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourcePath: 'fixtures/sample-clip.mp4', name: 'hero-shot.mp4' }),
    });
    const { asset: vidAsset } = await vidImport.json();

    const audImport = await fetch(`${srv.origin}/api/projects/m7-finish-demo/media/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourcePath: 'fixtures/sample-clip.mp4', name: 'locked-anthem.mp4', kind: 'audio' }),
    });
    const { asset: audAsset } = await audImport.json();

    // Seed two adjacent Main Video clips with crossfade, per-aspect framing, music clip, music.lock, diagonal clay reveal, and waiting_for_node generation
    const seedOps = await fetch(`${srv.origin}/api/projects/m7-finish-demo/ops`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        actor: { kind: 'owner', name: 'director' },
        ops: [
          { op: 'add_clip', id: 'v_shot_1', trackId: 'trk_video_1', mediaId: vidAsset.id, name: 'Shot 1', startSec: 0, durationSec: 0.4 },
          { op: 'add_clip', id: 'v_shot_2', trackId: 'trk_video_1', mediaId: vidAsset.id, name: 'Shot 2', startSec: 0.4, durationSec: 0.4 },
          { op: 'set_transition', clipId: 'v_shot_2', edge: 'in', transition: { type: 'crossfade', durationSec: 0.15, easing: 'easeInOut' } },
          { op: 'set_framing', clipId: 'v_shot_1', aspect: '4:5', framing: { x: 0.1, y: 0, scale: 1.15 } },
          { op: 'add_clip', id: 'a_music', trackId: 'trk_audio_1', mediaId: audAsset.id, name: 'locked-anthem.mp4', startSec: 0, durationSec: 0.8 },
          { op: 'set_music_lock', track: 'locked-anthem.mp4', startS: 0, dropFrame: 0, fps: 60 },
          { op: 'add_captions', cues: [{ id: 'c_duck', startSec: 0.2, endSec: 0.5, text: 'Ducking test line' }] },
          { op: 'set_duck', clipId: 'a_music', enabled: true, targetDb: -12 },
          { op: 'set_reveal', startFrame: 2, lengthFrames: 10, direction: 'sw', enabled: true },
          { op: 'add_generation', id: 'g_take', clipId: 'c_take', name: 'Take Stack Shot', status: 'waiting_for_node', version: 3, durationSec: 0.4 },
          { op: 'attach_ref', clipId: 'c_take', ref: { id: 'r_orig', role: 'original_reference', path: 'sources/ref.png', sha256: 'hash_good_111' } },
        ],
      }),
    });
    expect(seedOps.status).toBe(200);
    const seeded = await seedOps.json();
    const duckedMusic = seeded.project.timeline.clips.find((c) => c.id === 'a_music');
    expect(duckedMusic.keyframes.some((k) => k.property === 'volume' && k.value === 0.251)).toBe(true);

    // Test set_drop shifts locked music clip and writes project's music.lock copy
    const dropRes = await fetch(`${srv.origin}/api/projects/m7-finish-demo/ops`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        actor: { kind: 'owner', name: 'director' },
        ops: [{ op: 'set_drop', dropFrame: 12, fps: 60 }],
      }),
    });
    expect(dropRes.status).toBe(200);
    const afterDrop = await dropRes.json();
    expect(afterDrop.project.musicLock.dropFrame).toBe(12);
    expect(afterDrop.project.timeline.clips.find((c) => c.id === 'a_music').startSec).toBeCloseTo(0.2, 3);
    const lockCopyText = await fsp.readFile(path.join(tempRoot, 'projects', 'm7-finish-demo', 'music.lock'), 'utf8');
    expect(JSON.parse(lockCopyText).dropFrame).toBe(12);

    // Shift drop back to 0 for clean export window
    await fetch(`${srv.origin}/api/projects/m7-finish-demo/ops`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ actor: { kind: 'owner' }, ops: [{ op: 'set_drop', dropFrame: 0, fps: 60 }] }),
    });

    // Test take stack + set_active_take + stale_version 409 + pinned original_reference hash mismatch blocking export & lint
    const takesRes = await fetch(`${srv.origin}/api/projects/m7-finish-demo/ops`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        actor: { kind: 'agent', name: 'worker-b' },
        ops: [
          { op: 'complete_generation', clipId: 'c_take', takeId: 'take_v3_pass', mediaId: vidAsset.id, originalRefHash: 'hash_good_111', engineId: 'prism-oddity', nodeName: 'node-alpha', gateVerdict: 'Pass', version: 3 },
          { op: 'complete_generation', clipId: 'c_take', takeId: 'take_v4_bad_hash', mediaId: vidAsset.id, originalRefHash: 'hash_mismatched_999', engineId: 'prism-oddity', nodeName: 'node-alpha', gateVerdict: 'Fail', version: 4 },
        ],
      }),
    });
    expect(takesRes.status).toBe(200);

    // Stale version queue_add (v2 < passed v3) must return 409 stale_version
    const staleQueueRes = await fetch(`${srv.origin}/api/projects/m7-finish-demo/ops`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        actor: { kind: 'agent', name: 'worker-b' },
        ops: [{ op: 'queue_add', clipId: 'c_take', version: 2 }],
      }),
    });
    expect(staleQueueRes.status).toBe(409);
    expect((await staleQueueRes.json()).error).toBe('stale_version');

    // Lint flags original_reference_hash_mismatch and active take with mismatched hash blocks export (409)
    const hashLint = await (await fetch(`${srv.origin}/api/projects/m7-finish-demo/lint?preset=threads_9x16`)).json();
    expect(hashLint.issues.some((i) => i.code === 'original_reference_hash_mismatch')).toBe(true);

    const blockedHashExport = await fetch(`${srv.origin}/api/projects/m7-finish-demo/exports`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ preset: 'instagram_4x5_feed', startSec: 0, endSec: 0.6, fps: 30 }),
    });
    expect(blockedHashExport.status).toBe(409);
    expect((await blockedHashExport.json()).error).toBe('original_reference_hash_mismatch');

    // Switch active take back to the valid take_v3_pass via set_active_take
    const switchTakeRes = await fetch(`${srv.origin}/api/projects/m7-finish-demo/ops`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        actor: { kind: 'owner' },
        ops: [{ op: 'set_active_take', clipId: 'c_take', takeId: 'take_v3_pass' }],
      }),
    });
    expect(switchTakeRes.status).toBe(200);

    // Non-integer FPS down-convert (60 -> 24) refused with HTTP 400 and 1 clear sentence
    const badFpsRes = await fetch(`${srv.origin}/api/projects/m7-finish-demo/exports`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ preset: 'instagram_4x5_feed', startSec: 0, endSec: 0.6, fps: 24 }),
    });
    expect(badFpsRes.status).toBe(400);
    const badFpsJson = await badFpsRes.json();
    expect(badFpsJson.code).toBe('invalid_export_fps');
    expect(badFpsJson.error).toMatch(/integer ratio/i);

    // Multi-destination batch export at valid integer-ratio down-convert (60 -> 30): Reply 4:5 + Reels 9:16
    const sse = openSseCollector(srv.origin);
    await sse.readyPromise;
    try {
      const batchRes = await fetch(`${srv.origin}/api/projects/m7-finish-demo/exports/batch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          presets: ['reply_4x5', 'reels_9x16'],
          startSec: 0,
          endSec: 0.6,
          fps: 30,
        }),
      });
      expect(batchRes.status).toBe(202);
      const batchJson = await batchRes.json();
      expect(batchJson.jobs).toHaveLength(2);

      for (const jobStub of batchJson.jobs) {
        const doneEvt = await sse.waitFor(
          (e) => (e.type === 'export_complete' || e.type === 'export_failed') && e.job?.jobId === jobStub.jobId,
          90_000,
        );
        if (doneEvt.type === 'export_failed') {
          throw new Error(`Batch job ${jobStub.preset} failed: ${doneEvt.job.error}\n${doneEvt.job.logs.join('\n')}`);
        }
        expect(doneEvt.job.audioVerified).toBeDefined();
        expect(doneEvt.job.audioVerified.ok).toBe(true);
        expect(doneEvt.job.audioVerified.summary).toMatch(/Audio verified/i);

        if (doneEvt.job.preset === 'instagram_4x5_feed') {
          expect(doneEvt.job.outputs.some((o) => o.kind === 'finish_json')).toBe(true);
          const finishDisk = JSON.parse(
            await fsp.readFile(path.join(tempRoot, 'projects', 'm7-finish-demo', 'renders', 'finish.json'), 'utf8'),
          );
          expect(finishDisk.targetLufs).toBe(-16);
          expect(finishDisk.width).toBe(1080);
          expect(finishDisk.height).toBe(1350);
          expect(finishDisk.scaleFilter).toBe('lanczos');
          expect(finishDisk.reveal?.direction).toBe('sw');
        }
        if (doneEvt.job.preset === 'short_9x16_cut') {
          const vOut = doneEvt.job.outputs.find((o) => o.kind === 'video');
          const probed = await probeMediaFile(path.join(tempRoot, 'projects', 'm7-finish-demo', vOut.relPath), 'reels');
          const vs = probed.raw.streams.find((s) => s.codec_type === 'video');
          expect(vs.width).toBe(1080);
          expect(vs.height).toBe(1920);
        }
      }
    } finally {
      sse.close();
    }

    // Music lock mismatch returns 409 { error: 'music_lock_mismatch', expected, actual } with NO bypass
    await fetch(`${srv.origin}/api/projects/m7-finish-demo/ops`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        actor: { kind: 'owner' },
        ops: [{ op: 'set_music_lock', track: 'different-track.wav', startS: 0, dropFrame: 0 }],
      }),
    });
    const lockFailRes = await fetch(`${srv.origin}/api/projects/m7-finish-demo/exports`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ preset: 'instagram_4x5_feed', force: true }),
    });
    expect(lockFailRes.status).toBe(409);
    const lockFailJson = await lockFailRes.json();
    expect(lockFailJson.error).toBe('music_lock_mismatch');
    expect(lockFailJson.expected.track).toBe('different-track.wav');
    expect(lockFailJson.actual.clipId).toBe('a_music');
  }, 120_000);
}
