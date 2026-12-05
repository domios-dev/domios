import { execFileSync } from 'node:child_process';


import { expect, it } from 'vitest';


import {
  REPO_ROOT,
  runDomiosJson,
  appApiUrl,
  waitForBackendHealthy,
  readTimelineTimecodeSec,
  waitForSavedProject,
  attachErrorGuards,
} from './studio-support';
import type { StudioFixture } from './studio-support';

export function registerStudioEditingCases(getFixture: () => StudioFixture): void {
  it('exercises M4 read-only timeline, Preview|Library (G/Esc), Library drag-to-timeline, Cut Transition popover, ProjectSwitcher (Ctrl+P), Settings (Ctrl+,), C12 Changes & reload persistence', async () => {
    const { app, browser, qaMetrics, openStudioContext } = getFixture();
    const { context, page, guards } = await openStudioContext('dark');
    try {
      const targetUrl = `${app.serve_url}?project=stress-5min&theme=dark`;
      await page.goto(targetUrl, { waitUntil: 'networkidle' });

      // Wait for Studio UI & stress-5min project to finish hydrating via ProjectSwitcher
      await page.locator('[data-testid="preview-stage"]').waitFor({ state: 'visible' });
      await page.locator('section[aria-label="Multi-track timeline"]').waitFor({ state: 'visible' });
      await page.waitForFunction(() => {
        const trigger = document.querySelector('[data-testid="project-switcher-trigger"]');
        return Boolean(trigger && trigger.textContent && trigger.textContent.toLowerCase().includes('stress'));
      });

      // 0. Verify legacy Media panel & manual timeline edit buttons are completely removed
      await expect(page.locator('aside[aria-label="Media"]').count()).resolves.toBe(0);
      await expect(page.getByRole('button', { name: 'Split', exact: true }).count()).resolves.toBe(0);
      await expect(page.getByRole('button', { name: 'Delete', exact: true }).count()).resolves.toBe(0);
      await expect(page.getByRole('button', { name: 'Snap', exact: true }).count()).resolves.toBe(0);
      await expect(page.getByRole('button', { name: 'Ripple', exact: true }).count()).resolves.toBe(0);

      // Verify Read-Only Inspector & Read-Only Captions have zero manual edit inputs
      await page.locator('[data-testid="readonly-inspector"]').waitFor({ state: 'visible' });
      await expect(
        page.locator('[data-testid="readonly-inspector"] input, [data-testid="readonly-inspector"] select, [data-testid="readonly-inspector"] textarea').count(),
      ).resolves.toBe(0);

      await page.locator('[data-testid="inspector-tab-captions"]').click();
      await page.locator('[data-testid="readonly-captions-panel"]').waitFor({ state: 'visible' });
      await expect(
        page.locator('[data-testid="readonly-captions-panel"] input, [data-testid="readonly-captions-panel"] textarea').count(),
      ).resolves.toBe(0);
      await page.locator('[data-testid="inspector-tab-clip"]').click();

      const initialProj = (await (
        await fetch(appApiUrl(app.serve_url, 'projects/stress-5min'))
      ).json()) as {
        metadata: { revision: number };
        timeline: { clips: Array<{ id: string; startSec: number; durationSec: number }> };
      };
      const initialClipCount = initialProj.timeline.clips.length;
      expect(initialClipCount).toBe(75);

      // Focus preview stage (non-editable element) so global keyboard shortcuts fire
      await page.locator('[data-testid="preview-stage"]').click();

      // 1. Space: play then pause; J/K/L shuttle
      const t0 = await readTimelineTimecodeSec(page);
      await page.keyboard.press('Space');
      await page.waitForTimeout(380);
      await page.keyboard.press('Space');
      const tAfterSpace = await readTimelineTimecodeSec(page);
      expect(tAfterSpace).toBeGreaterThan(t0 + 0.12);
      await page.waitForTimeout(180);
      const tPausedCheck = await readTimelineTimecodeSec(page);
      expect(Math.abs(tPausedCheck - tAfterSpace)).toBeLessThan(0.05);

      await page.keyboard.press('l');
      await page.keyboard.press('l');
      await page.waitForTimeout(420);
      await page.keyboard.press('k');
      const tAfterL = await readTimelineTimecodeSec(page);
      expect(tAfterL).toBeGreaterThan(tAfterSpace + 0.35);

      await page.keyboard.press('j');
      await page.waitForTimeout(320);
      await page.keyboard.press('k');
      const tAfterJ = await readTimelineTimecodeSec(page);
      expect(tAfterJ).toBeLessThan(tAfterL - 0.1);

      // 2. Verify S and Delete shortcuts do NOT mutate clips on the read-only timeline
      await page.keyboard.press('s');
      await page.keyboard.press('Delete');
      await page.waitForTimeout(250);
      const afterNoopKeysProj = (await (
        await fetch(appApiUrl(app.serve_url, 'projects/stress-5min'))
      ).json()) as { timeline: { clips: unknown[] } };
      expect(afterNoopKeysProj.timeline.clips.length).toBe(initialClipCount);

      // 3. ProjectSwitcher (Ctrl+P opens 360px popover, Esc closes)
      await page.keyboard.press('Control+p');
      await page.locator('[data-testid="project-switcher-popover"]').waitFor({ state: 'visible' });
      const popBox = await page.locator('[data-testid="project-switcher-popover"]').boundingBox();
      expect(popBox).not.toBeNull();
      expect(Math.round(popBox!.width)).toBe(360);
      await page.keyboard.press('Escape');
      await page.locator('[data-testid="project-switcher-popover"]').waitFor({ state: 'hidden' });

      // 4. Settings (Ctrl+, opens full-viewport SettingsView hiding timeline, Esc closes)
      await page.keyboard.press('Control+,');
      await page.locator('[data-testid="settings-view"]').waitFor({ state: 'visible' });
      await page.keyboard.press('Escape');
      await page.locator('[data-testid="settings-view"]').waitFor({ state: 'hidden' });

      // 5. Preview | Library toggle via G / Esc while timeline remains visible underneath
      await page.keyboard.press('g');
      await page.locator('[data-testid="library-view"]').waitFor({ state: 'visible' });
      await expect(
        page.locator('section[aria-label="Multi-track timeline"]').isVisible(),
      ).resolves.toBe(true);

      // Select a Library tile and verify Read-Only Inspector displays its Details & Used on timeline
      const firstTile = page.locator('.vs-library-tile').first();
      await firstTile.waitFor({ state: 'visible' });
      const draggedItemId = await firstTile.getAttribute('data-library-item-id');
      expect(draggedItemId).toBeTruthy();
      await firstTile.click();
      await page.locator('[data-testid="inspector-usages-section"]').waitFor({ state: 'visible' });

      // Drag Library item onto compatible 3D Scene track right at clip_scene_01's end (t = 12s -> x = 480px at 40px/s)
      // so magnetic snap lands it cleanly adjacent to clip_scene_01 as ONE owner add_clip op!
      const stageViewport = page.locator('[data-testid="timeline-stage-viewport"]');
      const stageBox = await stageViewport.boundingBox();
      expect(stageBox).not.toBeNull();
      const dragPayload = JSON.stringify({
        id: draggedItemId,
        kind: 'scene',
        name: 'Dropped Library Scene',
        relPath: 'builtin:hero-orbit',
        durationSec: 4,
      });
      await page.evaluate(
        ({ payload, dropX, dropY }) => {
          const dt = new DataTransfer();
          dt.setData('application/x-vs-library-item', payload);
          const target = document.querySelector('[data-testid="timeline-stage-viewport"]');
          if (!target) throw new Error('timeline-stage-viewport not found');
          target.dispatchEvent(
            new DragEvent('dragover', {
              bubbles: true,
              cancelable: true,
              clientX: dropX,
              clientY: dropY,
              dataTransfer: dt,
            }),
          );
          target.dispatchEvent(
            new DragEvent('drop', {
              bubbles: true,
              cancelable: true,
              clientX: dropX,
              clientY: dropY,
              dataTransfer: dt,
            }),
          );
        },
        {
          payload: dragPayload,
          dropX: stageBox!.x + 480,
          dropY: stageBox!.y + 52,
        },
      );

      const afterDropProj = await waitForSavedProject(
        app.serve_url,
        'stress-5min',
        (p) => ((p.timeline as { clips: unknown[] })?.clips?.length ?? 0) === initialClipCount + 1,
      );
      expect((afterDropProj.timeline as { clips: unknown[] }).clips.length).toBe(
        initialClipCount + 1,
      );

      // Esc returns from Library back to Preview
      await page.keyboard.press('Escape');
      await page.locator('[data-testid="preview-stage"]').waitFor({ state: 'visible' });

      // 6. Cut Transition Handle & 240px Popover (apply wipe with direction -> owner set_transition op)
      const cutHandle = page.locator('[data-testid^="cut-handle-"]').first();
      await cutHandle.waitFor({ state: 'attached' });
      const cutRightClipId = (await cutHandle.getAttribute('data-testid'))!.replace(
        'cut-handle-',
        '',
      );
      await cutHandle.click({ force: true });
      await page.locator('[data-testid="cut-transition-popover"]').waitFor({ state: 'visible' });
      await page.locator('[data-transition-choice="wipe"]').click();
      await page.locator('[data-testid="cut-transition-direction-group"]').waitFor({ state: 'visible' });
      await page.locator('[data-direction-choice="right"]').click();
      // Instant-apply popover (Reviewer C13): no Cancel/Apply buttons; Escape closes cleanly
      await expect(page.locator('[data-testid="cut-transition-apply"]').count()).resolves.toBe(0);
      await page.keyboard.press('Escape');
      await page.locator('[data-testid="cut-transition-popover"]').waitFor({ state: 'hidden' });

      await waitForSavedProject(app.serve_url, 'stress-5min', (p) => {
        const clips = (p.timeline as {
          clips?: Array<{ id: string; transitionIn?: { type: string; direction?: string } | null }>;
        })?.clips;
        const c = clips?.find((cl) => cl.id === cutRightClipId);
        return c?.transitionIn?.type === 'wipe' && c?.transitionIn?.direction === 'right';
      });

      // 7. Apply an agent op via Ops API, then verify C12 Changes shows "Ask to revert" (never Undo)
      //    for agent op and "Undo" for owner op; and Ctrl+Z undoes ONLY the owner op!
      const agentOpRes = await fetch(appApiUrl(app.serve_url, 'projects/stress-5min/ops'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          actor: { kind: 'agent', name: 'Nora' },
          ops: [{ op: 'add_marker', timeSec: 5, label: 'Beat check' }],
        }),
      });
      expect(agentOpRes.status).toBe(200);
      const agentOpJson = (await agentOpRes.json()) as { entry: { id: string } };

      await page.locator('[data-testid="inspector-tab-changes"]').click();
      await page.locator('[data-testid="changes-panel"]').waitFor({ state: 'visible' });
      await page
        .locator(`[data-testid="change-ask-revert-${agentOpJson.entry.id}"]`)
        .waitFor({ state: 'visible' });
      await expect(
        page.locator(`[data-testid="change-undo-${agentOpJson.entry.id}"]`).count(),
      ).resolves.toBe(0);

      // Clicking "Ask to revert" opens & prefills CommentComposer
      await page.locator(`[data-testid="change-ask-revert-${agentOpJson.entry.id}"]`).click();
      await page.locator('[data-testid="comment-composer"]').waitFor({ state: 'visible' });
      const prefilledText = await page.locator('[data-testid="comment-composer-input"]').inputValue();
      expect(prefilledText.toLowerCase()).toContain('revert');
      await page.keyboard.press('Escape');
      await page.locator('[data-testid="comment-composer"]').waitFor({ state: 'hidden' });

      // Ctrl+Z skips the agent op and undoes the owner transition op!
      await page.locator('[data-testid="preview-stage"]').click();
      await page.keyboard.press('Control+z');
      const beforeReloadProj = await waitForSavedProject(app.serve_url, 'stress-5min', (p) => {
        const log = (p.changeLog as Array<{ summary?: string; actor?: { kind?: string } }>) ?? [];
        const last = log[log.length - 1];
        return Boolean(last && last.actor?.kind === 'owner' && last.summary?.startsWith('undo '));
      });
      const revBeforeReload = (beforeReloadProj.metadata as { revision: number }).revision;
      expect(revBeforeReload).toBeGreaterThan(initialProj.metadata.revision);

      // Assert zero console/page errors before backend restart
      guards.assertClean();
      await page.close();

      // 8. Trigger REAL `domios app reload <APP_ID>` and verify project.json persists identically
      const reloadResp = runDomiosJson<{ result?: { revision?: number; app_id?: string } }>([
        'app',
        'reload',
        app.app_id,
      ]);
      expect(reloadResp.result?.app_id).toBe(app.app_id);
      const newRevision = reloadResp.result?.revision ?? 0;
      expect(newRevision).toBeGreaterThan(app.revision);
      app.revision = newRevision;

      const postReloadHealth = await waitForBackendHealthy(app.serve_url);
      expect(postReloadHealth.ok).toBe(true);

      const reloadedPage = await context.newPage();
      const reloadedGuards = attachErrorGuards(reloadedPage);
      await reloadedPage.goto(targetUrl, { waitUntil: 'networkidle' });
      await reloadedPage.locator('[data-testid="preview-stage"]').waitFor({ state: 'visible' });
      await reloadedPage.waitForFunction(() => {
        const trigger = document.querySelector('[data-testid="project-switcher-trigger"]');
        return Boolean(trigger && trigger.textContent && trigger.textContent.toLowerCase().includes('stress'));
      });

      const afterReloadProj = (await (
        await fetch(appApiUrl(app.serve_url, 'projects/stress-5min'))
      ).json()) as Record<string, unknown>;
      expect(afterReloadProj).toEqual(beforeReloadProj);

      const logsText = execFileSync('domios', ['app', 'logs', app.app_id, '--tail', '100'], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        windowsHide: true,
      });
      expect(logsText).toContain('[video-studio-backend] listening on http://127.0.0.1:');
      expect(logsText.toLowerCase()).not.toContain('error:');

      qaMetrics.shortcutsAndReload = {
        spacePlayDeltaSec: Number((tAfterSpace - t0).toFixed(3)),
        shuttleLDeltaSec: Number((tAfterL - tAfterSpace).toFixed(3)),
        shuttleJDeltaSec: Number((tAfterJ - tAfterL).toFixed(3)),
        clipsInitial: initialClipCount,
        clipsAfterLibraryDrop: initialClipCount + 1,
        projectRevisionPersisted: revBeforeReload,
        appRevisionAfterReload: newRevision,
        identicalAfterReload: true,
      };

      reloadedGuards.assertClean();
    } finally {
      await context.close();
    }
  });

  it('updates clip status live via PATCH & timeline_sync set_clip_status (persisting across reload) and supports 4:5 preview framing & Instagram Feed (4:5) export preset', async () => {
    const { app, browser, qaMetrics, openStudioContext } = getFixture();
    // 0. Verify open handles on running app exclude board_update
    if (Array.isArray(app.open_handles) && app.open_handles.length > 0) {
      expect(app.open_handles).not.toContain('board_update');
      expect(app.open_handles).toEqual(
        expect.arrayContaining(['render_progress', 'scene_register', 'timeline_sync']),
      );
    }

    const cliStatusPayload = {
      projectSlug: 'stress-5min',
      op: 'set_clip_status',
      clipId: 'clip_scene_01',
      status: 'in_review',
    };

    // 1. Verify live Domios CLI open-handle post authorization & acceptance on timeline_sync
    const cliPost = runDomiosJson<{ result?: { ok?: boolean; app_id?: string } }>([
      'app',
      'post',
      app.app_id,
      '--handle',
      'timeline_sync',
      JSON.stringify(cliStatusPayload),
    ]);
    expect(cliPost.result?.ok).toBe(true);
    expect(cliPost.result?.app_id).toBe(app.app_id);

    // 2. Mount the live running Workspace App inside a domios.app/1 host iframe harness
    //    so real `/__domios/bridge.js` -> `domios-bridge.ts` -> React UI -> `./api/projects/stress-5min/handles`
    //    is exercised end-to-end with zero mocking.
    const { context, page, guards } = await openStudioContext('dark');
    try {
      const iframeSrc = `${app.serve_url}?project=stress-5min&theme=dark`;
      await page.setContent(`<!doctype html>
<html>
<head><meta charset="utf-8"><style>html,body,iframe{margin:0;padding:0;width:100%;height:100%;border:0;overflow:hidden;}</style></head>
<body>
  <iframe id="studio-frame" src="${iframeSrc}"></iframe>
  <script>
    window.__hostEvents = [];
    window.__lastState = null;
    window.addEventListener('message', (ev) => {
      const d = ev.data;
      if (!d || typeof d !== 'object') return;
      window.__hostEvents.push(d);
      if (d.type === 'domios:state') {
        window.__lastState = d.state;
      }
      if (d.type === 'domios:ready') {
        const frame = document.getElementById('studio-frame');
        frame.contentWindow.postMessage({
          protocol: 'domios.app/1',
          type: 'domios:init',
          appId: ${JSON.stringify(app.app_id)},
          title: 'Video Studio',
          openHandles: ['render_progress', 'scene_register', 'timeline_sync'],
          theme: { mode: 'dark', vars: {} }
        }, '*');
      }
    });
  </script>
</body>
</html>`);

      // Wait for real bridge.js domios:ready + domios:state snapshot
      await page.waitForFunction(
        () => {
          const w = window as unknown as {
            __hostEvents?: Array<{ type?: string }>;
            __lastState?: { schema?: string; projectSlug?: string };
          };
          return (
            Boolean(w.__hostEvents?.some((e) => e.type === 'domios:ready')) &&
            w.__lastState?.schema === 'video-studio.state/1' &&
            w.__lastState?.projectSlug === 'stress-5min'
          );
        },
        null,
        { timeout: 15_000 },
      );

      const stateSnapshot = await page.evaluate(
        () => (window as unknown as { __lastState: Record<string, unknown> }).__lastState,
      );
      expect(stateSnapshot.schema).toBe('video-studio.state/1');
      expect(stateSnapshot.projectSlug).toBe('stress-5min');
      expect(stateSnapshot.trackCount).toBe(5);
      expect(stateSnapshot).not.toHaveProperty('boardSummary');

      const frame = page.frameLocator('#studio-frame');
      await frame.locator('[data-testid="preview-stage"]').waitFor({ state: 'visible' });

      const frameEl = await page.locator('#studio-frame').elementHandle();
      const studioFrame = await frameEl?.contentFrame();
      expect(studioFrame).not.toBeNull();

      // Verify in-app Board button is completely removed
      await expect(frame.getByRole('button', { name: 'Board', exact: true }).count()).resolves.toBe(
        0,
      );

      // Clip 01 (clip_scene_01) is auto-selected on load; verify read-only Inspector clip status display
      const statusDisplay = frame.locator('[data-testid="clip-status-display"]');
      await statusDisplay.waitFor({ state: 'attached' });

      // 3. PATCH /api/projects/stress-5min/clips/clip_scene_01/status -> 'in_progress'
      const patchRes = await fetch(
        appApiUrl(app.serve_url, 'projects/stress-5min/clips/clip_scene_01/status'),
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ status: 'in_progress' }),
        },
      );
      expect(patchRes.status).toBe(200);
      const patchJson = (await patchRes.json()) as { ok: boolean; status: string };
      expect(patchJson.ok).toBe(true);
      expect(patchJson.status).toBe('in_progress');

      // Live SSE update reflects in Read-Only Inspector without reload
      await studioFrame!.waitForFunction(
        () => {
          const el = document.querySelector('[data-testid="clip-status-display"]');
          return el?.getAttribute('data-clip-status') === 'in_progress';
        },
        null,
        { timeout: 8_000 },
      );

      // 4. Deliver exact domios.app/1 open-handle timeline_sync (set_clip_status: in_review)
      await page.evaluate((evtPayload) => {
        const iframe = document.getElementById('studio-frame') as HTMLIFrameElement;
        iframe.contentWindow?.postMessage(
          {
            protocol: 'domios.app/1',
            type: 'domios:message',
            handle: 'timeline_sync',
            sender_tab_id: '35a71fae',
            sender_tab_title: 'Nora',
            payload: evtPayload,
          },
          '*',
        );
      }, cliStatusPayload);

      await studioFrame!.waitForFunction(
        () => {
          const el = document.querySelector('[data-testid="clip-status-display"]');
          return el?.getAttribute('data-clip-status') === 'in_review';
        },
        null,
        { timeout: 8_000 },
      );

      // Wait for backend persistence of 'in_review'
      await waitForSavedProject(app.serve_url, 'stress-5min', (p) => {
        const clips = (p.timeline as { clips?: Array<{ id: string; status?: string }> })?.clips;
        return clips?.find((c) => c.id === 'clip_scene_01')?.status === 'in_review';
      });

      // 5. Transition in_review -> done via timeline_sync open handle
      await page.evaluate(() => {
        const iframe = document.getElementById('studio-frame') as HTMLIFrameElement;
        iframe.contentWindow?.postMessage(
          {
            protocol: 'domios.app/1',
            type: 'domios:message',
            handle: 'timeline_sync',
            sender_tab_id: '35a71fae',
            sender_tab_title: 'Nora',
            payload: {
              projectSlug: 'stress-5min',
              op: 'set_clip_status',
              clipId: 'clip_scene_01',
              status: 'done',
            },
          },
          '*',
        );
      });

      await studioFrame!.waitForFunction(
        () => {
          const el = document.querySelector('[data-testid="clip-status-display"]');
          return el?.getAttribute('data-clip-status') === 'done';
        },
        null,
        { timeout: 8_000 },
      );

      await waitForSavedProject(app.serve_url, 'stress-5min', (p) => {
        const clips = (p.timeline as { clips?: Array<{ id: string; status?: string }> })?.clips;
        return clips?.find((c) => c.id === 'clip_scene_01')?.status === 'done';
      });

      // 6. Verify 4:5 aspect ratio framing in PreviewPlayer (width / height ≈ 0.8)
      const aspectSelect = frame.locator('select[aria-label="Canvas aspect ratio"]');
      await aspectSelect.selectOption('4:5');
      const stageLocator = frame.locator('[data-testid="preview-stage"]');
      await studioFrame!.waitForFunction(() => {
        const el = document.querySelector('[data-testid="preview-stage"]');
        return el?.getAttribute('data-aspect-ratio') === '4:5';
      });

      const stageBox = await stageLocator.boundingBox();
      expect(stageBox).not.toBeNull();
      const stageRatio = stageBox!.width / stageBox!.height;
      expect(Math.abs(stageRatio - 0.8)).toBeLessThan(0.02);

      // 7. Verify Instagram Feed (4:5) preset is selectable in Export sheet
      await frame.getByRole('button', { name: 'Export', exact: true }).click();
      await frame.locator('[data-testid="export-dialog"]').waitFor({ state: 'visible' });
      const igPresetBtn = frame.locator('[data-preset-option="instagram_4x5_feed"]');
      await igPresetBtn.waitFor({ state: 'visible' });
      await expect(igPresetBtn.innerText()).resolves.toContain('4:5');
      await expect(igPresetBtn.innerText()).resolves.toContain('1080×1350');
      await igPresetBtn.click();
      await expect(igPresetBtn.getAttribute('aria-checked')).resolves.toBe('true');
      await frame.getByRole('button', { name: 'Close export sheet' }).click();

      // Restore aspect ratio to 16:9 before closing so subsequent stress/theme tests start clean
      await aspectSelect.selectOption('16:9');
      await studioFrame!.waitForFunction(() => {
        const el = document.querySelector('[data-testid="preview-stage"]');
        return el?.getAttribute('data-aspect-ratio') === '16:9';
      });

      guards.assertClean();
      await page.close();

      // 8. Verify clip status 'done' persists across real `domios app reload`
      const reloadResp = runDomiosJson<{ result?: { revision?: number; app_id?: string } }>([
        'app',
        'reload',
        app.app_id,
      ]);
      expect(reloadResp.result?.app_id).toBe(app.app_id);
      app.revision = reloadResp.result?.revision ?? app.revision + 1;
      await waitForBackendHealthy(app.serve_url);

      const postReloadRes = await fetch(appApiUrl(app.serve_url, 'projects/stress-5min'));
      expect(postReloadRes.ok).toBe(true);
      const postReloadProj = (await postReloadRes.json()) as {
        timeline: { clips: Array<{ id: string; status?: string }> };
      };
      const persistedClip = postReloadProj.timeline.clips.find((c) => c.id === 'clip_scene_01');
      expect(persistedClip?.status).toBe('done');

      qaMetrics.clipStatusAnd4x5 = {
        cliPostOk: true,
        bridgeReadyReceived: true,
        stateSnapshotSchema: stateSnapshot.schema,
        persistedClipStatus: persistedClip?.status,
        previewStage4x5Ratio: Number(stageRatio.toFixed(4)),
        instagramPresetSelectable: true,
      };
    } finally {
      await context.close();
    }
  });

}
