

import path from 'node:path';


import { expect, it } from 'vitest';


import { appApiUrl } from './studio-support';
import type { StudioFixture } from './studio-support';

export function registerStudioGenerationCases(getFixture: () => StudioFixture): void {
  it('renders M5 live generation boxes, 360px node-grouped queue popover, Export pending notice, and adapter-driven Read-Only Refs/Generation/Shot Inspector', async () => {
    const { app, browser, qaMetrics, openStudioContext } = getFixture();
    const slug = 'm5-gen-e2e';
    // Clean any leftover test project first
    await fetch(appApiUrl(app.serve_url, `projects/${slug}`), { method: 'DELETE' }).catch(() => {});

    // Create isolated test project via real backend API
    const createRes = await fetch(appApiUrl(app.serve_url, 'projects'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        slug,
        title: 'M5 Generation E2E',
        fps: 30,
        aspectRatio: '16:9',
        theme: 'dark',
      }),
    });
    expect(createRes.status).toBe(201);

    // Seed generation boxes (queued, running w/ live thumb, waiting_for_node, restricted adapter, failed, completed w/ refs & shotCard)
    const sampleThumbDataUrl =
      'data:image/svg+xml;utf8,' +
      encodeURIComponent(
        '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#1e3a5f"/><stop offset="100%" stop-color="#0f766e"/></linearGradient></defs><rect width="320" height="180" fill="url(#g)"/><circle cx="160" cy="90" r="38" fill="#38bdf8" fill-opacity="0.45"/></svg>',
      );

    const opsRes = await fetch(appApiUrl(app.serve_url, `projects/${slug}/ops`), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        actor: { kind: 'agent', name: 'Scene Builder', task: 'TASK-205' },
        ops: [
          {
            op: 'add_generation',
            id: 'gen_q',
            clipId: 'clip_gen_queued',
            trackId: 'trk_video_1',
            name: 'Queued Establishing Shot',
            startSec: 0,
            durationSec: 2.2,
            status: 'queued',
            engineId: 'synth-flow-v1',
            recipe: 'hero_pass',
            nodeId: 'node_alpha',
            nodeName: 'Render Node A',
            gpuLabel: 'Accelerator 24GB',
          },
          {
            op: 'add_generation',
            id: 'gen_run',
            clipId: 'clip_gen_running',
            trackId: 'trk_video_1',
            name: 'Atrium Live Render',
            startSec: 2.4,
            durationSec: 2.8,
            status: 'running',
            engineId: 'synth-flow-v1',
            recipe: 'hero_pass',
            nodeId: 'node_alpha',
            nodeName: 'Render Node A',
            gpuLabel: 'Accelerator 24GB',
            eta: 42,
            thumbPath: sampleThumbDataUrl,
            prompt: 'Sunlit glass atrium with slow dolly forward.',
          },
          {
            op: 'update_generation',
            clipId: 'clip_gen_running',
            status: 'running',
            progress: 42,
            eta: 42,
          },
          {
            op: 'add_generation',
            id: 'gen_wait',
            clipId: 'clip_gen_waiting',
            trackId: 'trk_scene3d_1',
            name: 'Offline Node Shot',
            startSec: 0.4,
            durationSec: 3.0,
            status: 'waiting_for_node',
            engineId: 'synth-flow-v1',
            recipe: 'hero_pass',
            nodeId: 'node_beta',
            nodeName: 'Render Node B',
            gpuLabel: 'Accelerator 16GB',
          },
          {
            op: 'add_generation',
            id: 'gen_noprogress',
            clipId: 'clip_gen_noprogress',
            trackId: 'trk_overlay_1',
            name: 'Opaque Adapter Pass',
            startSec: 3.0,
            durationSec: 3.0,
            status: 'running',
            engineId: 'synth-opaque-v0',
            recipe: 'default_pass',
            nodeId: 'node_alpha',
            nodeName: 'Render Node A',
            gpuLabel: 'Accelerator 24GB',
            eta: 80,
          },
          {
            op: 'update_generation',
            clipId: 'clip_gen_noprogress',
            status: 'running',
            progress: 75,
            eta: 80,
          },
          {
            op: 'add_generation',
            id: 'gen_fail',
            clipId: 'clip_gen_failed',
            trackId: 'trk_video_1',
            name: 'Failed Matte Pass',
            startSec: 5.4,
            durationSec: 2.1,
            status: 'queued',
            engineId: 'synth-flow-v1',
            recipe: 'hero_pass',
            nodeId: 'node_alpha',
            nodeName: 'Render Node A',
            gpuLabel: 'Accelerator 24GB',
          },
          {
            op: 'fail_generation',
            clipId: 'clip_gen_failed',
            reason: 'CUDA out of memory while allocating 2048x2048 latent tensor.',
          },
          {
            op: 'add_generation',
            id: 'gen_done',
            clipId: 'clip_gen_done',
            trackId: 'trk_video_1',
            name: 'Completed Hero Shot',
            startSec: 7.7,
            durationSec: 2.8,
            status: 'queued',
            engineId: 'synth-flow-v1',
            recipe: 'hero_pass',
            nodeId: 'node_alpha',
            nodeName: 'Render Node A',
            gpuLabel: 'Accelerator 24GB',
            prompt: 'Architectural pavilion at golden hour, crisp reflection, calm camera glide.',
            recipeJson: {
              sample_steps: 44,
              guidance_scale: 6.5,
              sampler_mode: 'quality',
              temporal_lock: true,
            },
          },
          {
            op: 'attach_ref',
            clipId: 'clip_gen_done',
            ref: {
              id: 'ref_orig_1',
              role: 'original_reference',
              label: 'Hero plate',
              path: sampleThumbDataUrl,
              pinned: true,
              sha256: 'sha256_pinned_hero',
            },
          },
          {
            op: 'attach_ref',
            clipId: 'clip_gen_done',
            ref: {
              id: 'ref_kf_96',
              role: 'keyframe',
              label: 'Anchor 096',
              path: sampleThumbDataUrl,
              keyframeIndex: 96,
              sourceSequenceFrame: 97,
              sobelFrameIndex: 96,
            },
          },
          {
            op: 'attach_ref',
            clipId: 'clip_gen_done',
            ref: {
              id: 'ref_cam_1',
              role: 'camera',
              label: 'Dolly arc',
              path: 'sources/camera/dolly.camera.json',
              cameraMeta: {
                frameCount: 120,
                fps: 24,
                fovMin: 35,
                fovMax: 42,
                points: [
                  { x: -2.5, z: 4.4, fov: 35 },
                  { x: -0.8, z: 2.9, fov: 37 },
                  { x: 0.9, z: 2.4, fov: 40 },
                  { x: 2.6, z: 3.8, fov: 42 },
                ],
              },
            },
          },
          {
            op: 'complete_generation',
            clipId: 'clip_gen_done',
            originalRefHash: 'sha256_drifted_take',
            gateVerdict: 'Pass',
          },
          {
            op: 'set_shot_card',
            clipId: 'clip_gen_done',
            shotCard: {
              stage: 'Lighting',
              taskKey: 'SHOT-04',
              verdict: 'Pass',
              summary: 'Golden-hour reflections match reference plate across full dolly arc.',
              gateVerdicts: {
                continuity_gate: 'Pass',
                framing_gate: 'Needs review',
              },
            },
          },
        ],
      }),
    });
    expect(opsRes.status).toBe(200);

    const { context, page, guards } = await openStudioContext('dark');
    try {
      // Supply declared model-agnostic engine manifests & render nodes via relative ./api/engines & ./api/config
      await page.route('**/api/engines', async (route) => {
        if (route.request().method() === 'GET') {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              ok: true,
              engines: [
                {
                  id: 'synth-flow-v1',
                  name: 'Synthetic Flow Engine',
                  version: '1.2.0',
                  inputs: [
                    { id: 'orig', name: 'Original reference', kind: 'reference_image', role: 'original_reference', required: true },
                    { id: 'kf', name: 'Control keyframe', kind: 'keyframes', role: 'keyframe' },
                  ],
                  parameters: [
                    { id: 'sample_steps', label: 'Sampling steps', type: 'integer', default: 28, unit: 'steps' },
                    { id: 'guidance_scale', label: 'Guidance scale', type: 'number', default: 6.5 },
                    { id: 'sampler_mode', label: 'Sampler mode', type: 'enum', default: 'balanced', options: ['fast', 'balanced', 'quality'] },
                    { id: 'temporal_lock', label: 'Temporal lock', type: 'boolean', default: true },
                  ],
                  outputs: { kind: 'video', mimeTypes: ['video/mp4'] },
                  capabilities: { progress: true, eta: true, thumbnail: true, liveThumbnail: true, cancel: true },
                  transport: { kind: 'http-job-queue', pollIntervalMs: 1500 },
                  recipes: [
                    {
                      id: 'hero_pass',
                      name: 'Hero pass',
                      params: { sample_steps: 28, guidance_scale: 6.5, sampler_mode: 'balanced', temporal_lock: true },
                    },
                  ],
                },
                {
                  id: 'synth-opaque-v0',
                  name: 'Opaque Batch Adapter',
                  version: '0.5.0',
                  inputs: [{ id: 'p', name: 'Prompt', kind: 'prompt_block', role: 'prompt', required: true }],
                  parameters: [],
                  outputs: { kind: 'video', mimeTypes: ['video/mp4'] },
                  capabilities: { progress: false, eta: false, thumbnail: false, liveThumbnail: false, cancel: false },
                  transport: { kind: 'custom', pollIntervalMs: 3000 },
                  recipes: [{ id: 'default_pass', name: 'Default pass', params: {} }],
                },
              ],
            }),
          });
          return;
        }
        await route.continue();
      });

      await page.route('**/api/config', async (route) => {
        if (route.request().method() === 'GET') {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              ok: true,
              config: {
                schemaVersion: 'video-studio.config/1',
                project: {
                  defaultFps: 30,
                  defaultDestination: 'youtube_16x9_1080p',
                  musicLockFileName: 'music.lock',
                  sequenceIndexBase: 1,
                  keyframeIndexBase: 0,
                },
                libraries: [],
                renderNodes: [
                  {
                    id: 'node_alpha',
                    name: 'Render Node A',
                    address: 'http://127.0.0.1:9011',
                    engines: ['synth-flow-v1', 'synth-opaque-v0'],
                    concurrency: 2,
                    gpuLabel: 'Accelerator 24GB',
                    status: 'online',
                  },
                  {
                    id: 'node_beta',
                    name: 'Render Node B',
                    address: 'http://127.0.0.1:9012',
                    engines: ['synth-flow-v1'],
                    concurrency: 1,
                    gpuLabel: 'Accelerator 16GB',
                    status: 'offline',
                  },
                ],
                gates: [
                  {
                    id: 'continuity_gate',
                    name: 'Continuity gate',
                    stage: 'Lighting',
                    verdictWords: ['Pass', 'Fail'],
                    blocks: 'export',
                  },
                ],
                destinations: [],
                deliveryTargets: [],
                importAdapters: [],
              },
            }),
          });
          return;
        }
        await route.continue();
      });

      await page.goto(`${app.serve_url}?project=${slug}&theme=dark`, {
        waitUntil: 'networkidle',
      });
      await page.locator('[data-testid="gen-box-clip_gen_running"]').waitFor({ state: 'visible' });

      // 1. Verify all 5 active generation boxes render with capability-respecting labels
      await expect(page.locator('[data-testid="gen-box-status-clip_gen_queued"]').innerText()).resolves.toContain('Queued');
      await expect(page.locator('[data-testid="gen-box-status-clip_gen_running"]').innerText()).resolves.toContain('Generating 42%');
      await expect(page.locator('[data-testid="gen-box-progress-clip_gen_running"]').count()).resolves.toBe(1);
      await expect(page.locator('[data-testid="gen-box-thumb-clip_gen_running"]').count()).resolves.toBe(1);
      await expect(page.locator('[data-testid="gen-box-status-clip_gen_waiting"]').innerText()).resolves.toContain('Waiting for Render Node B');
      await expect(page.locator('[data-testid="gen-box-status-clip_gen_failed"]').innerText()).resolves.toContain('Failed');

      // Opaque adapter box MUST omit %, ETA, progress bar, and Cancel menu
      const opaqueStatus = await page.locator('[data-testid="gen-box-status-clip_gen_noprogress"]').innerText();
      expect(opaqueStatus.trim()).toBe('Generating');
      expect(opaqueStatus).not.toContain('%');
      await expect(page.locator('[data-testid="gen-box-progress-clip_gen_noprogress"]').count()).resolves.toBe(0);
      await expect(page.locator('[data-testid="gen-box-menu-clip_gen_noprogress"]').count()).resolves.toBe(0);

      // 2. Verify toolbar "2 generating · 2 waiting" trigger & 360px node-grouped Queue Popover
      const genTrigger = page.locator('[data-testid="toolbar-generating-trigger"]');
      await genTrigger.waitFor({ state: 'visible' });
      await expect(genTrigger.innerText()).resolves.toContain('2 generating · 2 waiting');
      await genTrigger.click();

      const queuePop = page.locator('[data-testid="generation-queue-popover"]');
      await queuePop.waitFor({ state: 'visible' });
      await expect(page.locator('[data-testid="queue-node-group-node_alpha"]').count()).resolves.toBe(1);
      await expect(page.locator('[data-testid="queue-node-group-node_beta"]').count()).resolves.toBe(1);
      await expect(queuePop.innerText()).resolves.toContain('Waiting for Render Node B');
      await page.keyboard.press('Escape');

      // 3. Verify Export Dialog pending clips notice
      await page.getByRole('button', { name: 'Export', exact: true }).click();
      await page.locator('[data-testid="export-dialog"]').waitFor({ state: 'visible' });
      await expect(
        page.locator('[data-testid="export-pending-generations-notice"]').innerText(),
      ).resolves.toContain("4 clips are still generating. They'll be left out of this export.");
      await page.getByRole('button', { name: 'Close export sheet' }).click();

      // 4. Verify Failed box Inspector shows calm sentence, Retry button & collapsed Details
      await page.locator('[data-testid="gen-box-clip_gen_failed"]').click();
      await page.locator('[data-testid="inspector-generation-failed"]').waitFor({ state: 'visible' });
      await expect(page.locator('[data-testid="inspector-generation-failed"]').innerText()).resolves.toContain('GPU memory');
      await expect(page.locator('[data-testid="inspector-retry-btn"]').count()).resolves.toBe(1);

      // 5. Verify Completed clip Read-Only References, Adapter Params with "· changed", Shot Card & RefPreviewPopover SVG polyline
      await page.evaluate(() => {
        // Select completed clip via store/click helper by clicking on its timeline position or Inspector usage
      });
      await page.locator('[data-testid="viewport-tab-library"]').click();
      await page.locator('[data-testid="viewport-tab-preview"]').click();
      // Click completed clip at startSec=7.7s on video track using actual video track row center
      const konvaBox = await page
        .locator('section[aria-label="Multi-track timeline"] .konvajs-content')
        .boundingBox();
      const videoRowBox = await page
        .locator('[data-track-kind="video"]')
        .first()
        .boundingBox();
      expect(konvaBox).not.toBeNull();
      expect(videoRowBox).not.toBeNull();
      await page.mouse.click(
        konvaBox!.x + 680,
        videoRowBox!.y + videoRowBox!.height / 2,
      );
      await page.locator('[data-testid="inspector-references-section"]').waitFor({ state: 'visible' });

      const refsText = await page.locator('[data-testid="inspector-references-section"]').innerText();
      expect(refsText).toContain('Original reference · pinned');
      expect(refsText).toContain('Original reference hash changed');
      expect(refsText).toContain('kf-f096 -> seq/0097.png');
      expect(refsText).toContain("Keyframe kf-f096 doesn't match its source frame (f096 = seq/0097.png).");
      expect(refsText).toContain('120 frames · FOV 35–42°');
      expect(refsText).not.toContain('Add reference');

      // Open camera path RefPreviewPopover and verify SVG polyline
      await page.locator('[data-testid="ref-card-ref_cam_1"]').click();
      await page.locator('[data-testid="ref-camera-polyline"]').waitFor({ state: 'visible' });
      await expect(page.locator('[data-testid="ref-camera-polyline"] polyline').count()).resolves.toBe(1);
      await page.keyboard.press('Escape');

      // Verify Adapter-driven Generation parameters with "· changed" & Regenerate button
      await expect(page.locator('[data-testid="gen-param-changed-sample_steps"]').count()).resolves.toBe(1);
      await expect(page.locator('[data-testid="gen-param-changed-sampler_mode"]').count()).resolves.toBe(1);
      await expect(page.locator('[data-testid="gen-param-changed-guidance_scale"]').count()).resolves.toBe(0);
      await expect(page.locator('[data-testid="inspector-shot-section"]').innerText()).resolves.toContain('Continuity gate');

      // Click Regenerate -> opens CommentComposer with "What should be different? (optional)" + New seed + Engine/Recipe picker
      await page.locator('[data-testid="inspector-regenerate-btn"]').click();
      await page.locator('[data-testid="comment-composer-regenerate-options"]').waitFor({ state: 'visible' });
      await expect(page.locator('[data-testid="regenerate-new-seed-checkbox"]').count()).resolves.toBe(1);
      await expect(page.locator('[data-testid="regenerate-engine-select"]').count()).resolves.toBe(1);
      await page.keyboard.press('Escape');

      guards.assertClean();
    } finally {
      await context.close();
      await fetch(appApiUrl(app.serve_url, `projects/${slug}`), { method: 'DELETE' }).catch(() => {});
    }
  });

  it('exercises M8 Cross-Track Blends, Curves toggle, Compare Wipe/Side-by-Side, A/B Takes (set_active_take), Reveal/Drop owner ops, Source Transport & Export music.lock refusal / Export all', async () => {
    const { app, browser, qaMetrics, openStudioContext } = getFixture();
    const slug = `m8-e2e-${Date.now().toString(36)}`;
    const createRes = await fetch(appApiUrl(app.serve_url, 'projects'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        slug,
        title: 'M8 Blends & Finish E2E',
        fps: 30,
        aspectRatio: '16:9',
        theme: 'dark',
      }),
    });
    expect(createRes.status).toBe(201);

    // Seed cross-track overlapping video clips with blendRegion, takes, depth ref, beatGrid, musicLock & sourceTransport
    const seedOpsRes = await fetch(appApiUrl(app.serve_url, `projects/${slug}/ops`), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        actor: { kind: 'agent', name: 'Director' },
        ops: [
          {
            op: 'add_clip',
            id: 'clip_lower_plate',
            trackId: 'trk_scene3d_1',
            name: 'Base Scene',
            startSec: 0,
            durationSec: 6,
            inSec: 0,
            outSec: 6,
          },
          {
            op: 'add_clip',
            id: 'clip_upper_blend',
            trackId: 'trk_video_1',
            name: 'S02',
            startSec: 1.0,
            durationSec: 5.0,
            inSec: 0,
            outSec: 5.0,
            blendMode: 'screen',
          },
          {
            op: 'set_blend_region',
            id: 'blend_s02_screen',
            upperClipId: 'clip_upper_blend',
            lowerClipId: 'clip_lower_plate',
            duration: 1.5,
            curve: 'easeInOut',
            align: 'start',
          },
          {
            op: 'attach_ref',
            clipId: 'clip_upper_blend',
            ref: {
              id: 'ref_depth_pass',
              role: 'depth',
              label: 'Depth',
              path: 'sources/passes/depth_0001.png',
            },
          },
          {
            op: 'update_generation',
            clipId: 'clip_upper_blend',
            status: 'done',
            sourceTransport: {
              kind: 'http',
              label: 'Render Node A',
              nodeName: 'Render Node A',
            },
          },
          {
            op: 'complete_generation',
            clipId: 'clip_upper_blend',
            takeId: 'take_v1',
            version: 1,
            gateVerdict: 'Pass',
            sourceTransport: {
              kind: 'http',
              label: 'Render Node A',
              nodeName: 'Render Node A',
            },
          },
          {
            op: 'complete_generation',
            clipId: 'clip_upper_blend',
            takeId: 'take_v2',
            version: 2,
            gateVerdict: 'Needs review',
            sourceTransport: {
              kind: 'mesh',
              label: 'studio-peer',
              peer: 'studio-peer',
            },
          },
          {
            op: 'complete_generation',
            clipId: 'clip_upper_blend',
            takeId: 'take_v3',
            version: 3,
            gateVerdict: 'Pass',
            sourceTransport: {
              kind: 'handle',
              label: 'agent-tab-01',
              agentTab: 'agent-tab-01',
            },
          },
          {
            op: 'set_beat_grid',
            bpm: 120,
            fps: 30,
            beats: [0, 15, 30, 45, 60, 75, 90, 105, 120, 135, 150, 165, 180],
          },
          {
            op: 'set_music_lock',
            track: 'locked-theme.wav',
            startS: 0,
            dropFrame: 30,
            fps: 30,
          },
          {
            op: 'add_clip',
            id: 'clip_music_mismatch',
            trackId: 'trk_audio_1',
            name: 'different-track.wav',
            startSec: 0,
            durationSec: 6,
            inSec: 0,
            outSec: 6,
          },
        ],
      }),
    });
    expect(seedOpsRes.status).toBe(200);

    const { context, page, guards } = await openStudioContext('dark');
    let patchedTransportKind: string | null = null;
    let batchExportCalled = false;

    try {
      await page.route('**/api/config', async (route) => {
        if (route.request().method() === 'GET') {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              ok: true,
              config: {
                schemaVersion: 'video-studio.config/1',
                project: {
                  defaultFps: 30,
                  defaultDestination: 'youtube_16x9_1080p',
                  musicLockFileName: 'music.lock',
                  sequenceIndexBase: 1,
                  keyframeIndexBase: 0,
                },
                libraries: [],
                renderNodes: [
                  {
                    id: 'node_http_1',
                    name: 'Render Node A',
                    address: 'http://127.0.0.1:9011',
                    transportKind: 'http',
                    engines: ['generic-video'],
                    concurrency: 2,
                    gpuLabel: '24 GB GPU',
                    status: 'online',
                  },
                ],
                gates: [],
                destinations: [],
                deliveryTargets: [],
                importAdapters: [],
              },
            }),
          });
          return;
        }
        if (route.request().method() === 'PATCH') {
          const body = route.request().postDataJSON() as {
            renderNodes?: Array<{ transportKind?: string }>;
          };
          patchedTransportKind = body?.renderNodes?.[0]?.transportKind ?? null;
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ ok: true, config: body }),
          });
          return;
        }
        await route.continue();
      });

      await page.route(`**/api/projects/${slug}/exports/batch`, async (route) => {
        batchExportCalled = true;
        const nowIso = new Date().toISOString();
        await route.fulfill({
          status: 202,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            batchId: 'batch_e2e_1',
            status: 'queued',
            jobs: [
              {
                jobId: 'job_batch_1',
                projectSlug: slug,
                preset: 'hero_16x9_master',
                status: 'completed',
                phase: 'completed',
                progressPct: 100,
                etaSeconds: 0,
                logs: ['Audio verified · -14.0 LUFS'],
                outputs: [],
                audioVerified: {
                  ok: true,
                  hasAudio: true,
                  nonSilent: true,
                  driftSec: 0.01,
                  targetLufs: -14,
                  lufs: -14.0,
                  truePeak: -1.1,
                  summary: 'Audio verified · -14.0 LUFS',
                },
                createdAt: nowIso,
                updatedAt: nowIso,
                completedAt: nowIso,
              },
            ],
          }),
        });
      });

      await page.goto(`${app.serve_url}?project=${slug}&theme=dark`, {
        waitUntil: 'networkidle',
      });

      // 1. Cross-Track Blends: Curves toggle + clicking blend bracket selects read-only Blend Inspector + Source Transport line
      const curvesBtn = page.locator('[data-testid="track-curves-toggle-trk_video_1"]');
      await curvesBtn.waitFor({ state: 'visible' });
      await curvesBtn.click();
      await expect(curvesBtn.getAttribute('aria-pressed')).resolves.toBe('true');

      const blendBracket = page.locator('[data-agent-id="blend_s02_screen"]');
      await blendBracket.waitFor({ state: 'visible' });
      await expect(blendBracket.innerText()).resolves.toContain('Screen blend · 1.5s');
      await blendBracket.click();

      const effectInspector = page.locator('[data-testid="inspector-effect-region-section"]');
      await effectInspector.waitFor({ state: 'visible' });
      await expect(effectInspector.innerText()).resolves.toContain('Blend');
      await expect(effectInspector.innerText()).resolves.toContain('1.5s');
      // Effect Inspector header must NOT show "Via ..." transport line (kept only in Details)
      await expect(effectInspector.locator('[data-testid="inspector-source-transport"]').count()).resolves.toBe(0);

      // 2. Navigate to upper clip from Effect Inspector -> Source Transport line + Compare Takes modal (Loop 8 beats + set_active_take)
      await effectInspector.getByRole('button', { name: 'S02', exact: true }).click();
      await page.locator('[data-testid="inspector-compare-takes-btn"]').waitFor({ state: 'visible' });
      await page.locator('[data-testid="inspector-compare-takes-btn"]').click();

      const takesModal = page.locator('[data-testid="takes-compare-modal"]');
      await takesModal.waitFor({ state: 'visible' });
      await expect(page.locator('[data-testid="take-pane-take_v1"]').count()).resolves.toBe(1);
      await expect(page.locator('[data-testid="take-pane-take_v2"]').count()).resolves.toBe(1);
      await expect(page.locator('[data-testid="take-pane-take_v3"]').count()).resolves.toBe(1);
      // Takes pane headers show engine/recipe/node WITHOUT "Via ..." transport prefix
      await expect(takesModal.innerText()).resolves.not.toContain('Via HTTP API');
      await expect(takesModal.innerText()).resolves.not.toContain('Via mesh peer');

      // Toggle Loop 8 beats
      const loopBtn = page.locator('[data-testid="takes-loop-8-beats-btn"]');
      await loopBtn.click();
      await expect(loopBtn.getAttribute('aria-pressed')).resolves.toBe('true');

      // Click "Use" on take_v1 -> invokes owner op set_active_take
      await page.locator('[data-testid="take-use-btn-take_v1"]').click();
      await page.locator('[data-testid="take-active-take_v1"]').waitFor({ state: 'visible' });
      await page.keyboard.press('Escape');
      await expect(page.locator('[data-testid="inspector-source-transport"]').innerText()).resolves.toContain('Via HTTP API · Render Node A');

      // 3. Verify Monitor/Compare bar is completely removed (owner override) and full-width Metric-Ruler Scrubber + # Guides render cleanly
      await expect(page.locator('[data-testid="preview-monitor-lane-1"]').count()).resolves.toBe(0);
      await expect(page.locator('[data-testid="preview-compare-split"]').count()).resolves.toBe(0);
      await page.locator('[data-testid="preview-metric-ruler"]').waitFor({ state: 'visible' });
      await page.locator('[data-testid="preview-ruler-playhead"]').waitFor({ state: 'visible' });

      // Switch to 9:16 and enable # Guides -> verify centered 4:5 safe zone renders
      await page.locator('select[aria-label="Canvas aspect ratio"]').selectOption('9:16');
      await page.locator('button[aria-label="Toggle safe-area framing guides"]').click();
      await page.locator('[data-testid="preview-safe-zone-4x5"]').waitFor({ state: 'visible' });
      await page.locator('button[aria-label="Toggle safe-area framing guides"]').click();
      await page.locator('select[aria-label="Canvas aspect ratio"]').selectOption('16:9');

      // 4. Diagonal Reveal via set_reveal op & Beat-Snapped Drop Marker
      await page.locator('[data-testid="music-drop-marker"]').waitFor({ state: 'visible' });
      const revealOpRes = await fetch(appApiUrl(app.serve_url, `projects/${slug}/ops`), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          actor: { kind: 'owner', name: 'Owner' },
          ops: [
            {
              op: 'set_reveal',
              reveal: {
                enabled: true,
                startFrame: 0,
                lengthFrames: 60,
                direction: 'sw',
              },
            },
          ],
        }),
      });
      expect(revealOpRes.status).toBe(200);
      await page.locator('[data-testid="preview-reveal-overlay"][data-reveal-direction="sw"]').waitFor({ state: 'visible' });
      await expect(
        page.locator('[data-testid="preview-reveal-overlay"]').getAttribute('data-reveal-direction'),
      ).resolves.toBe('sw');

      // 5. Settings -> Render nodes transportKind configuration persists via PATCH ./api/config
      await page.locator('[data-testid="toolbar-settings-btn"]').click();
      await page.locator('[data-settings-section="nodes"]').click();
      await expect(page.locator('[data-testid="node-transport-summary-node_http_1"]').innerText()).resolves.toContain('HTTP API');
      await page.locator('[data-testid="node-transport-kind-select"]').selectOption('mesh');
      await expect(page.locator('[data-testid="node-transport-summary-node_http_1"]').innerText()).resolves.toContain('Domios mesh peer');
      expect(patchedTransportKind).toBe('mesh');
      await page.keyboard.press('Escape');

      // 6. Export Dialog: music.lock mismatch shows "Music changed" + "Show difference" with NO "Export anyway" bypass
      await page.getByRole('button', { name: 'Export', exact: true }).click();
      const exportDialog = page.locator('[data-testid="export-dialog"]');
      await exportDialog.waitFor({ state: 'visible' });
      const lockNotice = page.locator('[data-testid="export-music-lock-notice"]');
      await lockNotice.waitFor({ state: 'visible' });
      await expect(lockNotice.innerText()).resolves.toContain('Music changed');
      await expect(exportDialog.innerText()).resolves.not.toContain('Export anyway');
      await page.locator('[data-testid="export-music-lock-diff"] summary').click();
      await expect(page.locator('[data-testid="export-music-lock-expected"]').innerText()).resolves.toContain('locked-theme.wav');
      await expect(page.locator('[data-testid="export-music-lock-actual"]').innerText()).resolves.toContain('different-track.wav');
      await page.getByRole('button', { name: 'Close export sheet' }).click();

      // Clear music.lock mismatch via ops, re-open Export Dialog, click "Export all" -> verifies /exports/batch & "Audio verified"
      await fetch(appApiUrl(app.serve_url, `projects/${slug}/ops`), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          actor: { kind: 'owner', name: 'Owner' },
          ops: [{ op: 'set_music_lock', musicLock: null }],
        }),
      });

      await page.getByRole('button', { name: 'Export', exact: true }).click();
      await exportDialog.waitFor({ state: 'visible' });
      await page.locator('[data-testid="export-all-btn"]').waitFor({ state: 'visible' });
      await page.locator('[data-testid="export-all-btn"]').click();
      await page.locator('[data-testid="export-audio-verified"]').waitFor({ state: 'visible' });
      expect(batchExportCalled).toBe(true);
      await expect(page.locator('[data-testid="export-audio-verified"]').innerText()).resolves.toContain('Audio verified · −14.0 LUFS');
      await page.getByRole('button', { name: 'Close export sheet' }).click();

      guards.assertClean();
    } finally {
      await context.close();
      await fetch(appApiUrl(app.serve_url, `projects/${slug}`), { method: 'DELETE' }).catch(() => {});
    }
  });

  it('renders 1.24 Audio App-Link timeline badge, double-click & MediaContextMenu openApp/Comment fallback, Inspector Linked audio section & plain-English Changes', async () => {
    const { app, browser, qaMetrics, openStudioContext } = getFixture();
    const slug = `audio-link-e2e-${Date.now().toString(36)}`;
    const createRes = await fetch(appApiUrl(app.serve_url, 'projects'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        slug,
        title: 'Audio App-Link E2E',
        fps: 30,
        aspectRatio: '16:9',
        theme: 'dark',
      }),
    });
    expect(createRes.status).toBe(201);

    const getRes = await fetch(appApiUrl(app.serve_url, `projects/${slug}?relink=0`));
    expect(getRes.status).toBe(200);
    const project = (await getRes.json()) as {
      metadata: { revision: number; durationSec: number };
      timeline: { clips: Array<Record<string, unknown>> };
      changeLog: Array<Record<string, unknown>>;
    };
    project.metadata.durationSec = Math.max(project.metadata.durationSec ?? 10, 12);
    project.timeline.clips.push({
      id: 'clip_linked_audio',
      trackId: 'trk_audio_1',
      name: 'Theme',
      startSec: 0,
      durationSec: 8,
      inSec: 0,
      outSec: 8,
      muted: false,
      volume: 1,
      speed: 1,
      blendMode: 'normal',
      transform: {
        x: 0,
        y: 0,
        scaleX: 1,
        scaleY: 1,
        rotationDeg: 0,
        anchorX: 0.5,
        anchorY: 0.5,
        opacity: 1,
        crop: { top: 0, right: 0, bottom: 0, left: 0 },
      },
      keyframes: [],
      refs: [],
      takes: [],
      appLink: {
        kind: 'app-link',
        app: 'audio-studio',
        project: 'theme-01',
        target: 'mix',
        revision: 7,
        follow: 'pinned',
        title: 'Theme',
        latestRevision: 9,
        newerRevisionAvailable: true,
      },
    });
    project.changeLog = Array.isArray(project.changeLog) ? project.changeLog : [];
    project.changeLog.push({
      id: 'chg_audio_relink_e2e',
      revision: (project.metadata.revision ?? 1) + 1,
      at: new Date().toISOString(),
      actor: { kind: 'agent', name: 'Composer' },
      ops: [{ op: 'relink_audio', clipId: 'clip_linked_audio' }],
      inverseOps: [],
      summary: "Audio 'Theme' updated to rev 7",
      changedClipIds: ['clip_linked_audio'],
    });

    const putRes = await fetch(appApiUrl(app.serve_url, `projects/${slug}`), {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ project }),
    });
    expect(putRes.status).toBe(200);

    const { context, page, guards } = await openStudioContext('dark');
    try {
      await page.goto(`${app.serve_url}?project=${slug}&theme=dark`, {
        waitUntil: 'networkidle',
      });

      // Scroll timeline down so the bottom Audio track (trk_audio_1) is in view
      const stageViewport = page.locator('[data-testid="timeline-stage-viewport"]');
      await stageViewport.waitFor({ state: 'visible' });
      await stageViewport.hover();
      await page.mouse.wheel(0, 240);

      // 1. Timeline displays linked audio clip title + revision + calm Newer rev available badge with data-agent-id intact
      const linkedClip = stageViewport.locator('[data-agent-id="clip_linked_audio"]');
      await linkedClip.waitFor({ state: 'visible' });
      await expect(linkedClip.locator('[data-testid="linked-audio-label"]').innerText()).resolves.toBe(
        'Theme · r7',
      );
      await expect(
        linkedClip.locator('[data-testid="linked-audio-newer-badge"]').innerText(),
      ).resolves.toContain('Newer rev available');

      // 2. Selecting clip displays calm read-only Linked audio section in Inspector
      await linkedClip.click();
      const linkedSection = page.locator('[data-testid="inspector-linked-audio-section"]');
      await linkedSection.waitFor({ state: 'visible' });
      await expect(page.locator('[data-testid="linked-audio-app"]').innerText()).resolves.toBe(
        'Audio Studio',
      );
      await expect(page.locator('[data-testid="linked-audio-project"]').innerText()).resolves.toContain(
        'Theme',
      );
      await expect(page.locator('[data-testid="linked-audio-target"]').innerText()).resolves.toBe(
        'Mix',
      );
      await expect(page.locator('[data-testid="linked-audio-revision"]').innerText()).resolves.toBe(
        'rev 7',
      );
      await expect(page.locator('[data-testid="linked-audio-follow"]').innerText()).resolves.toBe(
        'Pinned',
      );
      await expect(
        page.locator('[data-testid="inspector-linked-audio-newer"]').innerText(),
      ).resolves.toContain('Newer revision available (rev 9)');
      await expect(
        page.locator('[data-testid="inspector-open-linked-app-btn"]').innerText(),
      ).resolves.toContain('Open linked app');

      // 3. Right-click -> MediaContextMenu includes "Open in Audio Studio" and falls back to Comment composer when openApp is absent
      await linkedClip.click({ button: 'right' });
      const ctxMenu = page.locator('[data-testid="media-context-menu"]');
      await ctxMenu.waitFor({ state: 'visible' });
      const openAudioMenuItem = page.locator('[data-testid="media-ctx-open-linked-app"]');
      await expect(openAudioMenuItem.innerText()).resolves.toContain('Open in Audio Studio');
      await openAudioMenuItem.click();

      const composer = page.locator('[data-testid="comment-composer"]');
      await composer.waitFor({ state: 'visible' });
      await expect(page.locator('[data-testid="comment-composer-input"]').inputValue()).resolves.toBe(
        'Owner wants to edit linked audio theme-01',
      );
      await page.keyboard.press('Escape');
      await composer.waitFor({ state: 'hidden' });

      // 4. Double-click on linked audio clip also falls back cleanly to Comment composer when openApp is absent
      await linkedClip.dblclick();
      await composer.waitFor({ state: 'visible' });
      await expect(page.locator('[data-testid="comment-composer-input"]').inputValue()).resolves.toBe(
        'Owner wants to edit linked audio theme-01',
      );
      await page.keyboard.press('Escape');
      await composer.waitFor({ state: 'hidden' });

      // 5. Feature-detect window.domios.openApp when present -> calls openApp({ slug, project }) without opening Comment composer
      await page.evaluate(() => {
        const w = window as unknown as {
          __OPEN_APP_CALLS__?: Array<unknown>;
          domios?: Record<string, unknown>;
        };
        w.__OPEN_APP_CALLS__ = [];
        w.domios = {
          ...(w.domios ?? {}),
          openApp: async (payload: unknown) => {
            w.__OPEN_APP_CALLS__?.push(payload);
            return { ok: true, opened: true };
          },
        };
      });
      await linkedClip.dblclick();
      const openAppCalls = await page.evaluate(
        () =>
          (window as unknown as { __OPEN_APP_CALLS__?: Array<{ slug: string; project: string }> })
            .__OPEN_APP_CALLS__ ?? [],
      );
      expect(openAppCalls).toEqual([{ slug: 'audio-studio', project: 'theme-01' }]);
      await expect(composer.count()).resolves.toBe(0);

      // 6. Changes tab displays plain-English "Theme audio updated to rev 7"
      await page.locator('[data-testid="inspector-tab-changes"]').click();
      const changesPanel = page.locator('[data-testid="changes-panel"]');
      await changesPanel.waitFor({ state: 'visible' });
      await expect(changesPanel.innerText()).resolves.toContain('Theme audio updated to rev 7');

      guards.assertClean();
    } finally {
      await context.close();
      await fetch(appApiUrl(app.serve_url, `projects/${slug}`), { method: 'DELETE' }).catch(() => {});
    }
  });
}
