import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startServer } from '../server/index.mjs';
import { runCommandCapture } from '../server/media.mjs';
import {
  buildRenderProgressEmbedTag,
  discoverApiBase,
  parseFirstJsonObject,
  runCli,
} from '../src/cli/vs-cli.mjs';

const execFileAsync = promisify(execFile);

describe('vs CLI (bin/vs.mjs + src/cli/vs-cli.mjs) against real test backend', () => {
  let tempRoot;
  let srv;
  let contextFile;
  let sampleVideoPath;
  let silentVideoPath;
  let noAudioVideoPath;
  let runDirFixture;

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
        DOMIOS_AGENT_NAME: 'cli-test-agent',
        ...extraEnv,
      },
    });
    return { code, stdout: out, stderr: err };
  }

  beforeAll(async () => {
    tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'vs-cli-test-'));
    contextFile = path.join(tempRoot, '.vs-context.json');
    await fsp.mkdir(path.join(tempRoot, 'fixtures'), { recursive: true });

    sampleVideoPath = path.join(tempRoot, 'fixtures', 'audio-clip.mp4');
    silentVideoPath = path.join(tempRoot, 'fixtures', 'silent-clip.mp4');
    noAudioVideoPath = path.join(tempRoot, 'fixtures', 'no-audio.mp4');

    // 1. Valid H.264 + audible AAC MP4
    const r1 = await runCommandCapture('ffmpeg', [
      '-y', '-v', 'error',
      '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=24:duration=1.0',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=1.0',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '96k', '-movflags', '+faststart',
      sampleVideoPath,
    ]);
    if (r1.exitCode !== 0) throw new Error(`ffmpeg audio-clip failed: ${r1.stderr}`);

    // 2. Silent audio MP4
    const r2 = await runCommandCapture('ffmpeg', [
      '-y', '-v', 'error',
      '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=24:duration=0.5',
      '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo',
      '-t', '0.5',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '64k',
      silentVideoPath,
    ]);
    if (r2.exitCode !== 0) throw new Error(`ffmpeg silent-clip failed: ${r2.stderr}`);

    // 3. Video-only MP4 (NO_AUDIO)
    const r3 = await runCommandCapture('ffmpeg', [
      '-y', '-v', 'error',
      '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=24:duration=0.5',
      '-an',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      noAudioVideoPath,
    ]);
    if (r3.exitCode !== 0) throw new Error(`ffmpeg no-audio failed: ${r3.stderr}`);

    // 4. Read-only Clip Lab run dir fixture
    runDirFixture = path.join(tempRoot, 'runs', 'shot-01-v3');
    await fsp.mkdir(runDirFixture, { recursive: true });
    await fsp.writeFile(
      path.join(runDirFixture, 'recipe.json'),
      JSON.stringify({
        generator: 'comfyui',
        model: 'synth-video-v1',
        workflow: 'clay-to-neon.json',
        nodeName: 'node-alpha',
        gpuLabel: 'SynthGPU 24GB',
        seed: 777,
        cfg: 6.5,
        union: 0.8,
        durationSec: 3,
      }),
      'utf8',
    );
    await fsp.writeFile(path.join(runDirFixture, 'prompt.txt'), 'neon prism orbit reveal', 'utf8');
    await fsp.writeFile(path.join(runDirFixture, 'workflow-api.json'), '{"1":{}}', 'utf8');
    await fsp.writeFile(path.join(runDirFixture, 'result.json'), JSON.stringify({ status: 'done', ok: true }), 'utf8');
    await fsp.writeFile(path.join(runDirFixture, 'qa.json'), JSON.stringify({ verdict: 'PASS', notes: 'Crisp reveal' }), 'utf8');
    await fsp.copyFile(sampleVideoPath, path.join(runDirFixture, 'native.mp4'));

    // 5. Scene with window.__vs.getCamera
    const sceneDir = path.join(tempRoot, 'film', 'scenes', 'cli-scene');
    await fsp.mkdir(sceneDir, { recursive: true });
    await fsp.writeFile(
      path.join(sceneDir, 'index.html'),
      `<!doctype html><html><body style="margin:0;background:#101828;color:#fff;font:bold 36px sans-serif">
        <div id="label">CLI SCENE</div>
        <script>
          let p = { headline: 'CLI SCENE' };
          window.render = function(t) { document.getElementById('label').textContent = (p.headline || 'CLI') + ' t=' + t.toFixed(2); };
          window.__vs = {
            seek: (t) => window.render(t),
            setParams: (next) => { p = { ...p, ...next }; },
            getCamera: (t) => ({ position: [t, 1, 5], target: [0,0,0], up: [0,1,0], fov: 45, aspect: 16/9, near: 0.1, far: 100 })
          };
          window.render(0);
        </script>
      </body></html>`,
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

  it('runs bin/vs.mjs subprocess --help, projects new/use/list, status, and doctor cleanly', async () => {
    const binPath = path.resolve(process.cwd(), 'bin', 'vs.mjs');
    const helpRes = await execFileAsync(process.execPath, [binPath, '--help'], {
      env: { ...process.env, DOMIOS_APP_URL: srv.origin },
    });
    expect(helpRes.stdout).toContain('vs — Video Studio CLI');

    const newRes = await invokeCli(['projects', 'new', 'cli-demo', '--title', 'CLI Demo Film', '--json']);
    expect(newRes.code).toBe(0);
    expect(JSON.parse(newRes.stdout).slug).toBe('cli-demo');

    const useRes = await invokeCli(['projects', 'use', 'cli-demo', '--json']);
    expect(useRes.code).toBe(0);
    expect(JSON.parse(useRes.stdout).activeProject).toBe('cli-demo');

    const listRes = await invokeCli(['projects', 'list', '--json']);
    expect(listRes.code).toBe(0);
    expect(JSON.parse(listRes.stdout).projects.some((p) => p.slug === 'cli-demo')).toBe(true);

    const statusRes = await invokeCli(['status', '--json']);
    expect(statusRes.code).toBe(0);
    const statusJson = JSON.parse(statusRes.stdout);
    expect(statusJson.projectSlug).toBe('cli-demo');
    expect(statusJson.revision).toBe(0);

    const docRes = await invokeCli(['doctor', '--json']);
    expect(docRes.code).toBe(0);
    expect(JSON.parse(docRes.stdout).ok).toBe(true);
  });

  it('exercises ops apply (file & stdin), 409 explicit failure, non-conflicting auto-retry, and owner cut conflict', async () => {
    // ops apply via file
    const opsFile = path.join(tempRoot, 'batch.json');
    await fsp.writeFile(
      opsFile,
      JSON.stringify({
        ops: [
          { op: 'add_clip', id: 'c_one', trackId: 'trk_video_1', name: 'Shot 1', startSec: 0, durationSec: 5 },
          { op: 'add_clip', id: 'c_two', trackId: 'trk_overlay_1', name: 'Overlay 1', startSec: 1, durationSec: 3 },
        ],
      }),
      'utf8',
    );
    const applyFileRes = await invokeCli(['ops', 'apply', opsFile, '--json']);
    expect(applyFileRes.code).toBe(0);
    const rev1 = JSON.parse(applyFileRes.stdout).revision;

    // ops apply via stdin '-'
    const applyStdinRes = await invokeCli(['ops', 'apply', '-', '--json'], {
      stdinText: JSON.stringify([{ op: 'add_marker', id: 'mrk_stdin', timeSec: 1.5, label: 'Hook' }]),
    });
    expect(applyStdinRes.code).toBe(0);
    const rev2 = JSON.parse(applyStdinRes.stdout).revision;
    expect(rev2).toBe(rev1 + 1);

    // Explicit --expect-rev stale fails immediately with exact 1-sentence contract
    const staleRes = await invokeCli([
      'ops', 'apply', '-',
      '--expect-rev', String(rev1),
    ], {
      stdinText: JSON.stringify([{ op: 'add_marker', timeSec: 2, label: 'Fail' }]),
    });
    expect(staleRes.code).toBe(1);
    expect(staleRes.stderr.trim()).toBe(`project changed (rev ${rev2}), re-read with vs status`);

    // Owner 10-second Cut Conflict Rule via CLI
    const ownerSet = await invokeCli([
      'transition', 'set', 'c_one', '--type', 'crossfade', '--duration', '0.4',
      '--actor-kind', 'owner', '--json',
    ]);
    expect(ownerSet.code).toBe(0);

    const agentCutFail = await invokeCli(['clip', 'move', 'c_one', '--start', '0.5']);
    expect(agentCutFail.code).toBe(1);
    expect(agentCutFail.stderr.trim()).toMatch(/cut recently edited by owner \(rev \d+\), re-read with vs status/);
  });

  it('exercises clip/blend/caption/scene/format shorthands, gen lifecycle & import, queue, refs, camera, comments, lint, frame, render, undo & log', async () => {
    // Clip shorthands: add, move, trim, split, rm, clips list, clip show
    const addClip = await invokeCli([
      'clip', 'add', '--id', 'c_edit', '--track', 'trk_video_1', '--name', 'Editable', '--start', '6', '--duration', '4', '--json',
    ]);
    expect(addClip.code).toBe(0);

    const moveClip = await invokeCli(['clip', 'move', 'c_edit', '--start', '7', '--json']);
    expect(moveClip.code).toBe(0);

    const trimClip = await invokeCli(['clip', 'trim', 'c_edit', '--duration', '6', '--json']);
    expect(trimClip.code).toBe(0);

    const splitClip = await invokeCli(['clip', 'split', 'c_edit', '--at', '10', '--right-id', 'c_edit_r', '--json']);
    expect(splitClip.code).toBe(0);

    const showClip = await invokeCli(['clip', 'show', 'c_edit_r', '--json']);
    expect(showClip.code).toBe(0);
    expect(JSON.parse(showClip.stdout).clip.startSec).toBe(10);

    const rmClip = await invokeCli(['clip', 'rm', 'c_edit_r', '--json']);
    expect(rmClip.code).toBe(0);

    const listClips = await invokeCli(['clips', 'list', '--json']);
    expect(listClips.code).toBe(0);
    expect(JSON.parse(listClips.stdout).clips.some((c) => c.id === 'c_edit')).toBe(true);

    // Blend shorthand (mode + blend region)
    const blendRes = await invokeCli([
      'blend', 'set', 'c_two', '--mode', 'screen', '--lower', 'c_edit', '--duration', '1.0', '--align', 'start', '--json',
    ]);
    expect(blendRes.code).toBe(0);

    // Caption add & edit
    const capAdd = await invokeCli([
      'caption', 'add', '--id', 'cap_1', '--start', '0.2', '--end', '2.0', '--text', 'Hello Studio', '--json',
    ]);
    expect(capAdd.code).toBe(0);
    const capEdit = await invokeCli(['caption', 'edit', 'cap_1', '--text', 'Hello Video Studio', '--json']);
    expect(capEdit.code).toBe(0);

    // Scene register + params + camera export
    const sceneImport = await fetch(`${srv.origin}/api/projects/cli-demo/media/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourcePath: 'film/scenes/cli-scene/index.html', name: 'CLI Scene' }),
    });
    expect(sceneImport.status).toBe(201);

    const sceneReg = await invokeCli([
      'scene', 'register', '--id', 'cli-scene', '--name', 'CLI Scene', '--entry', 'scenes/cli-scene/index.html',
      '--duration', '4', '--track', 'trk_scene3d_1', '--json',
    ]);
    expect(sceneReg.code).toBe(0);

    const projAfterReg = await (await fetch(`${srv.origin}/api/projects/cli-demo`)).json();
    const sceneClip = projAfterReg.timeline.clips.find((c) => c.trackId === 'trk_scene3d_1');
    expect(sceneClip).toBeDefined();

    const paramsRes = await invokeCli([
      'scene', 'params', sceneClip.id, '--set', 'headline=Updated via CLI', '--json',
    ]);
    expect(paramsRes.code).toBe(0);

    const camRes = await invokeCli([
      'camera', 'export', '--scene', 'cli-scene', '--in', '0', '--out', '0.25', '--fps', '12', '--depth', '--json',
    ]);
    expect(camRes.code).toBe(0);
    expect(JSON.parse(camRes.stdout).camera.nativeCamera).toBe(true);

    // Format set
    const fmtRes = await invokeCli(['format', 'set', '--aspect', '16:9', '--fps', '24', '--duration', '12', '--json']);
    expect(fmtRes.code).toBe(0);

    // Generation lifecycle: add -> update -> done, plus fail & import (read-only!)
    const genAdd = await invokeCli([
      'gen', 'add', '--clip', 'c_gen1', '--name', 'Hero Clay', '--generator', 'comfyui',
      '--model', 'synth-video-v1', '--node', 'node-alpha', '--gpu-label', 'SynthGPU 24GB', '--seed', '123', '--cfg', '7', '--json',
    ]);
    expect(genAdd.code).toBe(0);
    const genUpd = await invokeCli(['gen', 'update', 'c_gen1', '--progress', '65', '--eta', '8s', '--json']);
    expect(genUpd.code).toBe(0);
    const genDone = await invokeCli(['gen', 'done', 'c_gen1', '--media-path', 'fixtures/audio-clip.mp4', '--json']);
    expect(genDone.code).toBe(0);

    const genAdd2 = await invokeCli(['gen', 'add', '--clip', 'c_gen2', '--name', 'Retry Shot', '--json']);
    expect(genAdd2.code).toBe(0);
    const genFail = await invokeCli(['gen', 'fail', 'c_gen2', '--reason', 'CUDA OOM', '--json']);
    expect(genFail.code).toBe(0);

    // gen import from runDirFixture (read-only check: files in runDirFixture untouched!)
    const filesBefore = (await fsp.readdir(runDirFixture)).sort();
    const genImport = await invokeCli(['gen', 'import', runDirFixture, '--name', 'Imported Run', '--json']);
    expect(genImport.code).toBe(0);
    const filesAfter = (await fsp.readdir(runDirFixture)).sort();
    expect(filesAfter).toEqual(filesBefore);

    // Queue commands
    expect((await invokeCli(['queue', 'add', 'c_gen1', '--json'])).code).toBe(0);
    expect((await invokeCli(['queue', 'add', 'c_gen2', '--json'])).code).toBe(0);
    expect((await invokeCli(['queue', 'reorder', 'c_gen2,c_gen1', '--json'])).code).toBe(0);
    expect((await invokeCli(['queue', 'remove', 'c_gen2', '--json'])).code).toBe(0);

    // Ref add & ls (original_reference pinned role)
    const refAdd = await invokeCli([
      'ref', 'add', 'c_gen1', '--role', 'original_reference', '--path', 'sources/original_ref.png', '--json',
    ]);
    expect(refAdd.code).toBe(0);
    const refLs = await invokeCli(['ref', 'ls', 'c_gen1', '--json']);
    expect(refLs.code).toBe(0);
    expect(JSON.parse(refLs.stdout).refs.length).toBe(1);

    // Comments ls, reply, resolve
    const cCreate = await fetch(`${srv.origin}/api/projects/cli-demo/comments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ timeSec: 1.0, text: 'Boost exposure' }),
    });
    const { comment } = await cCreate.json();
    expect((await invokeCli(['comments', 'ls', '--status', 'open', '--json'])).code).toBe(0);
    expect((await invokeCli(['comments', 'reply', comment.id, '--text', 'Working on it', '--status', 'working', '--json'])).code).toBe(0);
    expect((await invokeCli(['comments', 'resolve', comment.id, '--text', 'Done', '--json'])).code).toBe(0);

    // Finish & lock-music
    const finishRes = await invokeCli([
      'finish', '--reveal', '12-36', '--track', 'audio-clip.mp4', '--beat', '24', '--aspect', '16:9', '--json',
    ]);
    expect(finishRes.code).toBe(0);

    // A/B render
    const abOut = path.join(tempRoot, 'ab-test.mp4');
    const abRes = await invokeCli(['ab', sampleVideoPath, sampleVideoPath, '--beats', '4', '--out', abOut, '--json']);
    expect(abRes.code).toBe(0);
    expect(JSON.parse(abRes.stdout).sizeBytes).toBeGreaterThan(1000);

    // Audio-verified vs send: refuses NO_AUDIO & SILENT_AUDIO, passes valid audible MP4!
    const sendNoAudio = await invokeCli(['send', '--file', noAudioVideoPath]);
    expect(sendNoAudio.code).toBe(1);
    expect(sendNoAudio.stderr).toContain('NO_AUDIO');

    const sendSilent = await invokeCli(['send', '--file', silentVideoPath]);
    expect(sendSilent.code).toBe(1);
    expect(sendSilent.stderr).toContain('SILENT_AUDIO');

    const sendOk = await invokeCli(['send', '--file', sampleVideoPath, '--json']);
    expect(sendOk.code).toBe(0);
    const sendJson = JSON.parse(sendOk.stdout);
    expect(sendJson.verified).toBe(true);
    expect(sendJson.audioVerified.ok).toBe(true);
    expect(sendJson.audioVerified.summary).toMatch(/Audio verified/i);

    // Lint, Frame, Render Preview & Export
    const lintRes = await invokeCli(['lint', '--json']);
    expect(lintRes.code).toBe(0);
    expect(Array.isArray(JSON.parse(lintRes.stdout).issues)).toBe(true);

    const frameOut = path.join(tempRoot, 'frame-cli.png');
    const frameRes = await invokeCli(['frame', '--t', '0.5', '--aspect', '9:16', '--out', frameOut, '--json']);
    expect(frameRes.code).toBe(0);
    const pngHead = await fsp.readFile(frameOut);
    expect(pngHead[0]).toBe(0x89);
    expect(pngHead[1]).toBe(0x50);

    const prevRes = await invokeCli(['render', 'preview', '--start', '0', '--end', '0.4', '--fps', '24', '--json']);
    expect(prevRes.code).toBe(0);
    expect(JSON.parse(prevRes.stdout).job.status).toBe('completed');

    const expRes = await invokeCli(['render', 'export', '--preset', 'youtube', '--start', '0', '--end', '0.4', '--fps', '24', '--json']);
    expect(expRes.code).toBe(0);
    expect(JSON.parse(expRes.stdout).jobs[0].status).toBe('completed');

    // Log & Undo
    const logRes = await invokeCli(['log', '--limit', '5', '--json']);
    expect(logRes.code).toBe(0);
    expect(JSON.parse(logRes.stdout).entries.length).toBeGreaterThan(0);

    const undoRes = await invokeCli(['undo', '--json']);
    expect(undoRes.code).toBe(0);
    expect(JSON.parse(undoRes.stdout).ok).toBe(true);
  }, 120_000);

  it('auto-retries once on non-conflicting 409 when --expect-rev is omitted and refuses export on music.lock mismatch', async () => {
    // Verify auto-retry path: intercept first POST /ops with simulated 409 revision_conflict
    const realFetch = globalThis.fetch;
    let opsCalls = 0;
    globalThis.fetch = async (url, init) => {
      if (String(url).endsWith('/api/projects/cli-demo/ops') && init?.method === 'POST') {
        opsCalls += 1;
        if (opsCalls === 1) {
          return new Response(
            JSON.stringify({
              ok: false,
              error: 'revision_conflict',
              code: 'revision_conflict',
              currentRevision: 99,
              expectedRevision: 98,
            }),
            { status: 409, headers: { 'Content-Type': 'application/json' } },
          );
        }
      }
      return realFetch(url, init);
    };
    try {
      const retryRes = await invokeCli(['ops', 'apply', '-', '--json'], {
        stdinText: JSON.stringify([{ op: 'add_marker', id: 'mrk_retry', timeSec: 3.2, label: 'Auto-Retried' }]),
      });
      expect(retryRes.code).toBe(0);
      expect(opsCalls).toBe(2);
    } finally {
      globalThis.fetch = realFetch;
    }

    // Verify music.lock enforcement on export: add mismatched audio clip & verify vs export refuses
    const audioUpload = await fetch(`${srv.origin}/api/projects/cli-demo/media/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourcePath: 'fixtures/audio-clip.mp4', name: 'wrong-track.mp4', kind: 'audio' }),
    });
    expect(audioUpload.status).toBe(201);
    const { asset: wrongAudio } = await audioUpload.json();

    expect(
      (
        await invokeCli([
          'lock-music', '--track', 'canonical-anthem.wav', '--start-s', '0', '--drop-frame', '24', '--json',
        ])
      ).code,
    ).toBe(0);

    expect(
      (
        await invokeCli([
          'clip', 'add', '--id', 'c_wrong_music', '--track', 'trk_audio_1', '--media', wrongAudio.id,
          '--name', 'wrong-track', '--start', '0', '--duration', '1', '--json',
        ])
      ).code,
    ).toBe(0);

    const refusedExport = await invokeCli(['export', '--aspect', '16:9']);
    expect(refusedExport.code).toBe(1);
    expect(refusedExport.stderr).toMatch(/music\.lock|music_lock_mismatch/i);
  }, 60_000);

  it('supports vs config get|set|test, vs engine ls|show|add|validate, vs recipe ls|add, vs gate set, vs shot set, and stale queue guard', async () => {
    // 1. vs config get & set & test
    const cfgGet = await invokeCli(['config', 'get', 'project.defaultFps', '--json']);
    expect(cfgGet.code).toBe(0);
    expect(JSON.parse(cfgGet.stdout).value).toBe(30);

    const cfgSet = await invokeCli(['config', 'set', 'project.defaultFps', '24', '--json']);
    expect(cfgSet.code).toBe(0);
    expect(JSON.parse(cfgSet.stdout).config.project.defaultFps).toBe(24);

    // Add an offline render node via config set --file and test it
    const nodePatchPath = path.join(tempRoot, 'node-patch.json');
    await fsp.writeFile(
      nodePatchPath,
      JSON.stringify({
        renderNodes: [
          {
            id: 'node_cli_test',
            name: 'CLI Render Node',
            address: 'http://127.0.0.1:1',
            engines: ['synth-cli-engine'],
            concurrency: 1,
            gpuLabel: 'SynthGPU 16GB',
            status: 'not_tested',
          },
        ],
      }),
      'utf8',
    );
    expect((await invokeCli(['config', 'set', '--file', nodePatchPath, '--json'])).code).toBe(0);
    const cfgTest = await invokeCli(['config', 'test', 'node_cli_test', '--json']);
    expect(cfgTest.code).toBe(0);
    const testJson = JSON.parse(cfgTest.stdout);
    expect(testJson.status).toBe('offline');
    expect(testJson.message).toMatch(/CLI Render Node/);

    // 2. vs engine validate (invalid & valid), add, ls, show
    const badManifestPath = path.join(tempRoot, 'bad-engine.json');
    await fsp.writeFile(
      badManifestPath,
      JSON.stringify({ id: 'bad', name: 'Bad', version: '1', inputs: [], outputs: { kind: 'video' }, transport: { kind: 'http-job-queue' } }),
      'utf8',
    );
    const valBad = await invokeCli(['engine', 'validate', badManifestPath, '--json']);
    expect(valBad.code).toBe(1);
    expect(JSON.parse(valBad.stdout).valid).toBe(false);

    const goodManifestPath = path.join(tempRoot, 'good-engine.json');
    await fsp.writeFile(
      goodManifestPath,
      JSON.stringify({
        id: 'synth-cli-engine',
        name: 'Synthetic CLI Engine',
        version: '1.0.0',
        inputs: [
          { id: 'ref_img', kind: 'reference_image', role: 'original_reference', required: true },
          { id: 'prompt_in', kind: 'prompt_block', role: 'prompt', required: true },
        ],
        parameters: [{ id: 'steps', type: 'integer', default: 20, min: 4, max: 60 }],
        outputs: { kind: 'video', mimeTypes: ['video/mp4'] },
        capabilities: { progress: true, eta: true, thumbnail: false, cancel: true },
        transport: { kind: 'http-job-queue', submitPath: '/jobs' },
      }),
      'utf8',
    );
    expect((await invokeCli(['engine', 'validate', goodManifestPath, '--json'])).code).toBe(0);
    expect((await invokeCli(['engine', 'add', goodManifestPath, '--json'])).code).toBe(0);

    const engLs = await invokeCli(['engine', 'ls', '--json']);
    expect(engLs.code).toBe(0);
    expect(JSON.parse(engLs.stdout).engines.some((e) => e.id === 'synth-cli-engine')).toBe(true);

    const engShow = await invokeCli(['engine', 'show', 'synth-cli-engine', '--json']);
    expect(engShow.code).toBe(0);
    expect(JSON.parse(engShow.stdout).engine.version).toBe('1.0.0');

    // 3. vs recipe add & ls
    const recAdd = await invokeCli([
      'recipe', 'add', 'synth-cli-engine', '--id', 'fast-draft', '--name', 'Fast Draft', '--params', '{"steps":12}', '--json',
    ]);
    expect(recAdd.code).toBe(0);
    const recLs = await invokeCli(['recipe', 'ls', 'synth-cli-engine', '--json']);
    expect(recLs.code).toBe(0);
    expect(JSON.parse(recLs.stdout).recipes.some((r) => r.id === 'fast-draft')).toBe(true);

    // 4. vs gate set
    const gateSet = await invokeCli([
      'gate', 'set', '--id', 'qa_gate', '--name', 'QA Gate', '--stage', 'review', '--verdicts', 'Pass,Fail', '--blocks', 'export', '--json',
    ]);
    expect(gateSet.code).toBe(0);
    expect(JSON.parse(gateSet.stdout).gate.blocks).toBe('export');

    // 5. vs shot set --clip <id> --stage <name> --task <key> --verdict Pass --version v3 + stale queue refusal
    const shotSet = await invokeCli([
      'shot', 'set', '--clip', 'c_gen1', '--stage', 'review', '--task', 'task_shot_01', '--verdict', 'Pass', '--version', 'v3', '--json', '--full',
    ]);
    expect(shotSet.code).toBe(0);
    const shotClip = JSON.parse(shotSet.stdout).project.timeline.clips.find((c) => c.id === 'c_gen1');
    expect(shotClip.shotCard.stage).toBe('review');
    expect(shotClip.shotCard.task).toBe('task_shot_01');
    expect(shotClip.shotCard.verdict).toBe('Pass');

    const staleQueue = await invokeCli(['queue', 'add', 'c_gen1', '--version', '2']);
    expect(staleQueue.code).toBe(1);
    expect(staleQueue.stderr).toMatch(/stale|v2|v3/i);
  }, 60_000);

  it('exercises Stage 1 CLI UX fixes: media import, tracks ls, library ls, comments add, projects dup/rename/rm, clip pip, audio duck, subcommand --help, compact --json & rich errors', async () => {
    // Subcommand --help works and unknown command --help exits 1
    const clipAddHelp = await invokeCli(['clip', 'add', '--help']);
    expect(clipAddHelp.code).toBe(0);
    expect(clipAddHelp.stdout).toContain('Usage: vs clip add');

    const bogusHelp = await invokeCli(['nonexistent-cmd', '--help']);
    expect(bogusHelp.code).toBe(1);
    expect(bogusHelp.stderr).toMatch(/Unknown command/);

    // Create fresh project for Stage 1 CLI tests
    expect((await invokeCli(['projects', 'new', 'cli-ux', '--title', 'CLI UX Project', '--json'])).code).toBe(0);
    expect((await invokeCli(['projects', 'use', 'cli-ux', '--json'])).code).toBe(0);

    // vs tracks ls & vs status includes track IDs
    const tracksRes = await invokeCli(['tracks', 'ls', '--json']);
    expect(tracksRes.code).toBe(0);
    expect(JSON.parse(tracksRes.stdout).tracks.some((t) => t.id === 'trk_video_1')).toBe(true);

    const statusHuman = await invokeCli(['status']);
    expect(statusHuman.code).toBe(0);
    expect(statusHuman.stdout).toContain('trk_video_1');

    // vs media import <filePath>
    const mediaImp = await invokeCli(['media', 'import', sampleVideoPath, '--kind', 'video', '--json']);
    expect(mediaImp.code).toBe(0);
    const importedMedia = JSON.parse(mediaImp.stdout);
    expect(importedMedia.mediaId).toMatch(/^med_/);
    expect(importedMedia.relPath).toMatch(/^media\//);

    // vs library ls
    const libRes = await invokeCli(['library', 'ls', '--json']);
    expect(libRes.code).toBe(0);
    expect(JSON.parse(libRes.stdout).items.some((i) => i.id === importedMedia.mediaId)).toBe(true);

    // vs clip add validations: empty refused, unknown flag refused, nonexistent media refused
    expect((await invokeCli(['clip', 'add'])).code).toBe(1);
    const badFlag = await invokeCli(['clip', 'add', '--name', 'Test', '--bogus-flag', '1']);
    expect(badFlag.code).toBe(1);
    expect(badFlag.stderr).toMatch(/Unknown flag/);

    const missingMed = await invokeCli(['clip', 'add', '--media', 'med_does_not_exist']);
    expect(missingMed.code).toBe(1);
    expect(missingMed.stderr).toMatch(/not found/i);

    // vs clip add --file auto-imports & compact --json omits project by default!
    const clipAddCompact = await invokeCli([
      'clip', 'add', '--id', 'c_pip_target', '--track', 'trk_overlay_1', '--file', sampleVideoPath, '--start', '0', '--duration', '2', '--json',
    ]);
    expect(clipAddCompact.code).toBe(0);
    const compactJson = JSON.parse(clipAddCompact.stdout);
    expect(compactJson.ok).toBe(true);
    expect(compactJson.project).toBeUndefined();
    expect(compactJson.diff.addedClipIds).toContain('c_pip_target');

    // vs clip pip
    const pipCli = await invokeCli([
      'clip', 'pip', 'c_pip_target', '--corner', 'tr', '--size', '33', '--inset', '16', '--radius', '12', '--json', '--full',
    ]);
    expect(pipCli.code).toBe(0);
    const pipClip = JSON.parse(pipCli.stdout).project.timeline.clips.find((c) => c.id === 'c_pip_target');
    expect(pipClip.transform.scaleX).toBe(0.33);
    expect(pipClip.transform.borderRadius).toBe(12);

    // vs audio duck with visible volume keyframes
    expect((await invokeCli(['caption', 'add', '--start', '0.5', '--end', '1.5', '--text', 'Voice line', '--json'])).code).toBe(0);
    expect((await invokeCli(['clip', 'add', '--id', 'c_bgm', '--track', 'trk_audio_1', '--media', importedMedia.mediaId, '--start', '0', '--duration', '3', '--json'])).code).toBe(0);
    const duckCli = await invokeCli(['audio', 'duck', 'c_bgm', '--db', '-12', '--json', '--full']);
    expect(duckCli.code).toBe(0);
    const ducked = JSON.parse(duckCli.stdout).project.timeline.clips.find((c) => c.id === 'c_bgm');
    expect(ducked.ducking.enabled).toBe(true);
    expect(ducked.keyframes.filter((k) => k.property === 'volume').length).toBeGreaterThanOrEqual(2);

    // vs comments add
    const commentAdd = await invokeCli([
      'comments', 'add', '--text', 'Tighten PiP corner', '--clip', 'c_pip_target', '--t', '0.5', '--track', 'trk_overlay_1', '--json',
    ]);
    expect(commentAdd.code).toBe(0);
    expect(JSON.parse(commentAdd.stdout).comment.text).toBe('Tighten PiP corner');

    // vs gen update --node / --gpu-label & vs gen done rejecting absolute --media-path
    expect((await invokeCli(['gen', 'add', '--clip', 'c_g_ux', '--name', 'Gen UX', '--json'])).code).toBe(0);
    const genUpd = await invokeCli([
      'gen', 'update', 'c_g_ux', '--progress', '40', '--node', 'worker-west', '--gpu-label', 'GPU-24G', '--json', '--full',
    ]);
    expect(genUpd.code).toBe(0);
    const genClip = JSON.parse(genUpd.stdout).project.timeline.clips.find((c) => c.id === 'c_g_ux');
    expect(genClip.generation.nodeName).toBe('worker-west');
    expect(genClip.generation.gpuLabel).toBe('GPU-24G');

    const badAbsDone = await invokeCli(['gen', 'done', 'c_g_ux', '--media-path', sampleVideoPath]);
    expect(badAbsDone.code).toBe(1);
    expect(badAbsDone.stderr).toMatch(/workspace-relative|--file/i);

    // vs projects duplicate, rename, rm
    expect((await invokeCli(['projects', 'duplicate', 'cli-ux', '--new-slug', 'cli-ux-copy', '--title', 'UX Copy', '--json'])).code).toBe(0);
    expect((await invokeCli(['projects', 'rename', 'cli-ux-copy', '--title', 'UX Renamed', '--new-slug', 'cli-ux-ren', '--json'])).code).toBe(0);
    expect((await invokeCli(['projects', 'rm', 'cli-ux-ren', '--json'])).code).toBe(0);
  }, 60_000);

  it('auto-discovers tab-scoped Video Studio over team-scoped without DOMIOS_APP_PORT and prints render-progress embed tags', async () => {
    // 1. parseFirstJsonObject tolerates trailing Domios Inbound messages footer
    const withFooter = '{"result":{"active":[{"slug":"video-studio"}]}}\n\n## Inbound messages\nhello';
    expect(parseFirstJsonObject(withFooter)?.result?.active?.[0]?.slug).toBe('video-studio');

    // 2. Tab-scoped instance beats team-scoped instance without DOMIOS_APP_PORT,
    //    strips query string from serve_url, and falls back to backend_runtime.port if proxy fails
    const tabApp = {
      app_id: 'vs-tab-inst',
      slug: 'video-studio',
      scope: { kind: 'tab', tab_id: 'tab-fresh-01' },
      controller_tab_id: 'tab-fresh-01',
      serve_url: 'http://127.0.0.1:41001/apps/vs-tab-inst/index.html?rev=2',
      backend_runtime: { port: 41002, status: 'running' },
    };
    const teamApp = {
      app_id: 'vs-team-inst',
      slug: 'video-studio',
      scope: { kind: 'team', team_id: 'team-other' },
      controller_tab_id: null,
      serve_url: 'http://127.0.0.1:42001/apps/vs-team-inst/index.html',
      backend_runtime: { port: 42002, status: 'running' },
    };

    const queriedCalls = [];
    const probedUrls = [];
    const discovered = await discoverApiBase(
      { CODETERM_TAB_ID: 'tab-fresh-01' },
      {
        queryApps: (args) => {
          queriedCalls.push(args);
          if (args.includes('--tab')) return [tabApp];
          return [teamApp, tabApp];
        },
        probe: async (url) => {
          probedUrls.push(url);
          return url === 'http://127.0.0.1:41002' ? url : null;
        },
      },
    );
    expect(queriedCalls[0]).toEqual(['app', 'list', '--scope', 'tab', '--tab', 'tab-fresh-01', '--json']);
    expect(probedUrls).toEqual(['http://127.0.0.1:41001/apps/vs-tab-inst', 'http://127.0.0.1:41002']);
    expect(discovered).toBe('http://127.0.0.1:41002');

    // 3. Even when --tab query returns empty and --all returns team first, tab app still wins
    const discoveredFromAll = await discoverApiBase(
      { CODETERM_TAB_ID: 'tab-fresh-01', CODETERM_TEAM_ID: 'team-other' },
      {
        queryApps: (args) => (args.includes('--all') ? [teamApp, tabApp] : []),
        probe: async (url) => url,
      },
    );
    expect(discoveredFromAll).toBe('http://127.0.0.1:41001/apps/vs-tab-inst');

    // 4. buildRenderProgressEmbedTag & `vs render preview --no-wait --json` emit ready <ds-app> tag
    expect(buildRenderProgressEmbedTag('demo', 'job_99')).toBe(
      `<ds-app app="video-studio" view="render-progress" params='{"project":"demo","jobId":"job_99"}' />`,
    );

    expect((await invokeCli(['projects', 'new', 'embed-tag-proj', '--title', 'Embed Tag', '--json'])).code).toBe(0);
    expect((await invokeCli(['projects', 'use', 'embed-tag-proj', '--json'])).code).toBe(0);
    expect(
      (await invokeCli(['clip', 'add', '--id', 'c_embed', '--file', sampleVideoPath, '--start', '0', '--duration', '0.5', '--json'])).code,
    ).toBe(0);

    const noWait = await invokeCli(['render', 'preview', '--start', '0', '--end', '0.4', '--fps', '24', '--no-wait', '--json']);
    expect(noWait.code).toBe(0);
    const parsedNoWait = JSON.parse(noWait.stdout);
    expect(parsedNoWait.ok).toBe(true);
    expect(parsedNoWait.jobId).toBeTruthy();
    expect(parsedNoWait.embed).toBe(
      `<ds-app app="video-studio" view="render-progress" params='{"project":"embed-tag-proj","jobId":"${parsedNoWait.jobId}"}' />`,
    );

    // 5. Creating a project at 12 fps succeeds, rough-cut export returns progress jobId + embed + working /thumb
    const proj12 = await invokeCli(['projects', 'new', 'anim-12', '--title', 'Anim 12fps', '--fps', '12', '--json']);
    expect(proj12.code).toBe(0);
    expect(JSON.parse(proj12.stdout).project.metadata.fps).toBe(12);
    expect((await invokeCli(['projects', 'use', 'anim-12', '--json'])).code).toBe(0);
    expect(
      (await invokeCli(['clip', 'add', '--id', 'c_anim12', '--file', sampleVideoPath, '--start', '0', '--duration', '0.5', '--json'])).code,
    ).toBe(0);

    const roughRes = await invokeCli(['rough-cut', 'export', '--start', '0', '--end', '0.4', '--fps', '12', '--json']);
    expect(roughRes.code).toBe(0);
    const roughJson = JSON.parse(roughRes.stdout);
    expect(roughJson.ok).toBe(true);
    expect(roughJson.fps).toBe(12);
    expect(roughJson.jobId).toMatch(/^rough_/);
    expect(roughJson.embed).toBe(
      `<ds-app app="video-studio" view="render-progress" params='{"project":"anim-12","jobId":"${roughJson.jobId}"}' />`,
    );
    expect(roughJson.posterUrl).toContain(`/renders/${encodeURIComponent(roughJson.filename)}/thumb`);

    // Verify /renders/:filename/thumb returns real non-empty JPEG bytes
    const thumbResp = await fetch(
      `${srv.origin}/api/projects/anim-12/renders/${encodeURIComponent(roughJson.filename)}/thumb`,
    );
    expect(thumbResp.status).toBe(200);
    expect(thumbResp.headers.get('content-type')).toContain('image/');
    expect((await thumbResp.arrayBuffer()).byteLength).toBeGreaterThan(200);

    // Verify rough-cut --no-wait returns immediate progress embed tag
    const roughNoWait = await invokeCli(['rough-cut', 'export', '--start', '0', '--end', '0.4', '--fps', '12', '--no-wait', '--json']);
    expect(roughNoWait.code).toBe(0);
    const roughNoWaitJson = JSON.parse(roughNoWait.stdout);
    expect(roughNoWaitJson.ok).toBe(true);
    expect(roughNoWaitJson.jobId).toMatch(/^rough_/);
    expect(roughNoWaitJson.embed).toBe(
      `<ds-app app="video-studio" view="render-progress" params='{"project":"anim-12","jobId":"${roughNoWaitJson.jobId}"}' />`,
    );
  }, 45_000);
});
