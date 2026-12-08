import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startServer } from '../server/index.mjs';
import { runCli } from '../src/cli/vs-cli.mjs';

/**
 * Pure-JS deterministic 16-bit PCM mono WAV generator (zero GPU, zero FFmpeg spawn).
 */
function makeSineWavBuffer({ freqHz = 440, durationSec = 2.0, sampleRate = 48000, amplitude = 0.25 } = {}) {
  const numChannels = 1;
  const bitsPerSample = 16;
  const numSamples = Math.max(1, Math.round(durationSec * sampleRate));
  const dataSize = numSamples * numChannels * (bitsPerSample / 8);
  const buffer = Buffer.alloc(44 + dataSize);

  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write('WAVE', 8);
  buffer.write('fmt ', 12);
  buffer.writeUInt32LE(16, 16); // PCM chunk size
  buffer.writeUInt16LE(1, 20); // PCM format
  buffer.writeUInt16LE(numChannels, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * numChannels * (bitsPerSample / 8), 28);
  buffer.writeUInt16LE(numChannels * (bitsPerSample / 8), 32);
  buffer.writeUInt16LE(bitsPerSample, 34);
  buffer.write('data', 36);
  buffer.writeUInt32LE(dataSize, 40);

  const maxInt = 32767 * amplitude;
  for (let i = 0; i < numSamples; i++) {
    const sample = Math.round(Math.sin((2 * Math.PI * freqHz * i) / sampleRate) * maxInt);
    buffer.writeInt16LE(sample, 44 + i * 2);
  }
  return buffer;
}

function sha256Of(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

async function writeAudioContractRevision(libraryRoot, projectId, {
  revision,
  title = 'Theme',
  durationSec = 2.0,
  sampleRate = 48000,
  loudnessLufs = -14.0,
  mixFreqHz = 440,
  stems = {},
}) {
  const revDir = path.join(libraryRoot, 'renders', projectId, String(revision));
  await fsp.mkdir(revDir, { recursive: true });
  const mixBuf = makeSineWavBuffer({ freqHz: mixFreqHz, durationSec, sampleRate });
  await fsp.writeFile(path.join(revDir, 'mix.wav'), mixBuf);

  const stemNames = Object.keys(stems);
  const stemBuffers = {};
  if (stemNames.length > 0) {
    const stemsDir = path.join(revDir, 'stems');
    await fsp.mkdir(stemsDir, { recursive: true });
    for (const [stemName, freqHz] of Object.entries(stems)) {
      const sBuf = makeSineWavBuffer({ freqHz, durationSec, sampleRate });
      await fsp.writeFile(path.join(stemsDir, `${stemName}.wav`), sBuf);
      stemBuffers[stemName] = sBuf;
    }
  }

  const latestPayload = {
    revision,
    title,
    durationSec,
    sampleRate,
    loudnessLufs,
    ...(stemNames.length > 0 ? { stems: stemNames } : {}),
  };
  await fsp.writeFile(
    path.join(libraryRoot, 'renders', projectId, 'latest.json'),
    JSON.stringify(latestPayload, null, 2) + '\n',
    'utf8',
  );

  return {
    mixBuf,
    mixSha256: sha256Of(mixBuf),
    stemBuffers,
    latestPayload,
  };
}

describe('Audio Studio App-Link Contract (Backend, Ops, CLI & Containment)', () => {
  let tempRoot;
  let audioLibraryRoot;
  let contextFile;
  let srv;
  let rev1;
  let rev2;
  let rev3;
  let rev4;
  let mixClipId;
  let stemClipId;
  const projectSlug = 'audio-link-demo';
  const audioProjectId = 'theme-01';
  const libraryRootId = 'audio-lib';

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
        DOMIOS_AGENT_NAME: 'audio-link-test-agent',
        ...extraEnv,
      },
    });
    return { code, stdout, stderr };
  }

  async function apiJson(apiPath, options = {}) {
    const res = await fetch(`${srv.origin}${apiPath}`, {
      method: options.method || 'GET',
      headers: {
        ...(options.json !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(options.headers || {}),
      },
      body: options.json !== undefined ? JSON.stringify(options.json) : undefined,
    });
    const body = await res.json().catch(() => null);
    return { status: res.status, body };
  }

  beforeAll(async () => {
    tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'vs-audio-app-link-'));
    audioLibraryRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'vs-audio-lib-root-'));
    contextFile = path.join(tempRoot, '.vs-context.json');

    // Create rev 1 contract fixture inside the configured Library root
    rev1 = await writeAudioContractRevision(audioLibraryRoot, audioProjectId, {
      revision: 1,
      title: 'Theme',
      durationSec: 2.0,
      sampleRate: 48000,
      loudnessLufs: -14.0,
      mixFreqHz: 440,
      stems: { drums: 120 },
    });

    srv = await startServer({
      host: '127.0.0.1',
      port: 0,
      workspaceDir: tempRoot,
      projectsDir: path.join(tempRoot, 'projects'),
      configPath: path.join(tempRoot, 'studio.config.json'),
    });

    // Register the Library root strictly via studio.config.json API
    const cfgPatch = await apiJson('/api/config', {
      method: 'PATCH',
      json: {
        libraries: [
          {
            id: libraryRootId,
            name: 'Audio Renders Library',
            root: audioLibraryRoot,
            readOnly: true,
            importMode: 'reference',
          },
        ],
      },
    });
    expect(cfgPatch.status).toBe(200);
    expect(cfgPatch.body.config.libraries).toHaveLength(1);

    // Create Video Studio project, select it, and place a video clip on trk_video_1
    const mk = await invokeCli(['projects', 'new', projectSlug, '--title', 'Audio Link Demo', '--aspect', '16:9', '--fps', '30']);
    expect(mk.code).toBe(0);
    const use = await invokeCli(['projects', 'use', projectSlug]);
    expect(use.code).toBe(0);

    const addVid = await apiJson(`/api/projects/${projectSlug}/ops`, {
      method: 'POST',
      json: {
        actor: { kind: 'agent', name: 'audio-link-test-agent' },
        ops: [
          {
            op: 'add_clip',
            id: 'clip_video_hero',
            trackId: 'trk_video_1',
            name: 'Hero Video Shot',
            startSec: 0,
            durationSec: 4.0,
            inSec: 0,
            outSec: 4.0,
          },
        ],
      },
    });
    expect(addVid.status).toBe(200);
  });

  afterAll(async () => {
    if (srv) await srv.close();
    if (tempRoot) await fsp.rm(tempRoot, { recursive: true, force: true });
    if (audioLibraryRoot) await fsp.rm(audioLibraryRoot, { recursive: true, force: true });
  });

  it('1. links mix and stem clips at rev 1 via `vs audio link` strictly through configured Library root', async () => {
    const linkRes = await invokeCli([
      'audio',
      'link',
      '--app',
      'audio-studio',
      '--project',
      audioProjectId,
      '--library',
      libraryRootId,
      '--start',
      '0.5',
      '--json',
      '--full',
    ]);
    expect(linkRes.code, linkRes.stderr).toBe(0);
    const parsed = JSON.parse(linkRes.stdout);
    expect(parsed.ok).toBe(true);
    mixClipId = parsed.diff.addedClipIds[0];
    expect(mixClipId).toBeTruthy();

    const mixClip = parsed.project.timeline.clips.find((c) => c.id === mixClipId);
    expect(mixClip).toBeTruthy();
    expect(mixClip.name).toBe('Theme');
    expect(mixClip.startSec).toBe(0.5);
    expect(mixClip.durationSec).toBe(2.0);
    expect(mixClip.appLink).toMatchObject({
      kind: 'app-link',
      app: 'audio-studio',
      project: audioProjectId,
      target: 'mix',
      revision: 1,
      follow: 'latest',
      libraryRootId,
      title: 'Theme',
      latestRevision: 1,
      newerRevisionAvailable: false,
      durationSec: 2.0,
      sampleRate: 48000,
      loudnessLufs: -14.0,
    });

    const mixAsset = parsed.project.mediaBin.find((a) => a.id === mixClip.mediaId);
    expect(mixAsset).toBeTruthy();
    expect(mixAsset.relPath).toBe(`renders/${audioProjectId}/1/mix.wav`);
    expect(mixAsset.sha256).toBe(rev1.mixSha256);

    // Stream endpoint resolves linked WAV strictly from the configured Library root
    const streamRes = await fetch(`${srv.origin}/api/projects/${projectSlug}/media/${mixAsset.id}/stream`);
    expect(streamRes.status).toBe(200);
    const streamedBuf = Buffer.from(await streamRes.arrayBuffer());
    expect(sha256Of(streamedBuf)).toBe(rev1.mixSha256);

    // Trim the linked clip to prove non-destructive swaps preserve trim/offset
    const trimRes = await apiJson(`/api/projects/${projectSlug}/ops`, {
      method: 'POST',
      json: {
        actor: { kind: 'agent' },
        ops: [
          {
            op: 'trim_clip',
            clipId: mixClipId,
            inSec: 0.25,
            outSec: 1.75,
            durationSec: 1.5,
          },
        ],
      },
    });
    expect(trimRes.status).toBe(200);

    // Link drums stem as pinned on rev 1
    const stemRes = await invokeCli([
      'audio',
      'link',
      '--app',
      'audio-studio',
      '--project',
      audioProjectId,
      '--stem',
      'drums',
      '--pinned',
      '--library',
      libraryRootId,
      '--json',
      '--full',
    ]);
    expect(stemRes.code, stemRes.stderr).toBe(0);
    const stemParsed = JSON.parse(stemRes.stdout);
    stemClipId = stemParsed.diff.addedClipIds[0];
    const stemClip = stemParsed.project.timeline.clips.find((c) => c.id === stemClipId);
    expect(stemClip.appLink).toMatchObject({
      kind: 'app-link',
      target: 'stem:drums',
      revision: 1,
      follow: 'pinned',
    });
    const stemAsset = stemParsed.project.mediaBin.find((a) => a.id === stemClip.mediaId);
    expect(stemAsset.relPath).toBe(`renders/${audioProjectId}/1/stems/drums.wav`);
  });

  it('2. non-destructively swaps follow:latest clip to rev 2 on `vs audio relink`, preserves trims & video clips, and emits ONE changeLog entry', async () => {
    const beforeProj = (await apiJson(`/api/projects/${projectSlug}?relink=0`)).body;
    const videoClipBefore = beforeProj.timeline.clips.find((c) => c.id === 'clip_video_hero');

    // Simulate Audio Studio changing one note (440 Hz -> 523.25 Hz) and writing rev 2
    rev2 = await writeAudioContractRevision(audioLibraryRoot, audioProjectId, {
      revision: 2,
      title: 'Theme',
      durationSec: 2.0,
      sampleRate: 48000,
      loudnessLufs: -13.8,
      mixFreqHz: 523.25,
      stems: { drums: 125 },
    });
    expect(rev2.mixSha256).not.toBe(rev1.mixSha256);

    const relinkCli = await invokeCli(['audio', 'relink', '--json', '--full']);
    expect(relinkCli.code, relinkCli.stderr).toBe(0);
    const relinkBody = JSON.parse(relinkCli.stdout);
    expect(relinkBody.ok).toBe(true);
    expect(relinkBody.updated).toHaveLength(1);
    expect(relinkBody.updated[0]).toMatchObject({
      clipId: mixClipId,
      title: 'Theme',
      previousRevision: 1,
      revision: 2,
      relPath: `renders/${audioProjectId}/2/mix.wav`,
      musicLockChanged: false,
    });

    const mixClipAfter = relinkBody.project.timeline.clips.find((c) => c.id === mixClipId);
    expect(mixClipAfter.appLink.revision).toBe(2);
    expect(mixClipAfter.appLink.latestRevision).toBe(2);
    expect(mixClipAfter.appLink.newerRevisionAvailable).toBe(false);
    // Trims & offset preserved non-destructively!
    expect(mixClipAfter.startSec).toBe(0.5);
    expect(mixClipAfter.inSec).toBe(0.25);
    expect(mixClipAfter.outSec).toBe(1.75);
    expect(mixClipAfter.durationSec).toBe(1.5);
    expect(mixClipAfter.playbackRate).toBe(1);

    // MediaAsset now points to rev 2 WAV bytes
    const mixAssetAfter = relinkBody.project.mediaBin.find((a) => a.id === mixClipAfter.mediaId);
    expect(mixAssetAfter.relPath).toBe(`renders/${audioProjectId}/2/mix.wav`);
    expect(mixAssetAfter.sha256).toBe(rev2.mixSha256);

    const streamRes = await fetch(`${srv.origin}/api/projects/${projectSlug}/media/${mixAssetAfter.id}/stream`);
    expect(streamRes.status).toBe(200);
    expect(sha256Of(Buffer.from(await streamRes.arrayBuffer()))).toBe(rev2.mixSha256);

    // Video clips untouched, zero video re-render!
    const videoClipAfter = relinkBody.project.timeline.clips.find((c) => c.id === 'clip_video_hero');
    expect(videoClipAfter).toEqual(videoClipBefore);

    // Pinned stem clip stayed on rev 1 and flagged newerRevisionAvailable
    const stemClipAfter = relinkBody.project.timeline.clips.find((c) => c.id === stemClipId);
    expect(stemClipAfter.appLink.revision).toBe(1);
    expect(stemClipAfter.appLink.latestRevision).toBe(2);
    expect(stemClipAfter.appLink.newerRevisionAvailable).toBe(true);

    // Emitted ONE plain-English changeLog entry: "Theme audio updated to rev 2"
    const matchingEntries = (relinkBody.project.changeLog || []).filter(
      (e) => e.summary === 'Theme audio updated to rev 2',
    );
    expect(matchingEntries).toHaveLength(1);

    // Reloading project immediately after is idempotent (still ONE changeLog entry, no revision bump)
    const reload = await apiJson(`/api/projects/${projectSlug}`);
    expect(reload.status).toBe(200);
    expect(reload.body.metadata.revision).toBe(relinkBody.revision);
    expect(
      reload.body.changeLog.filter((e) => e.summary === 'Theme audio updated to rev 2'),
    ).toHaveLength(1);
  });

  it('3. pins clip via `vs audio follow <clipId> pinned`, stays on rev 2 when rev 3 arrives, and flags newerRevisionAvailable', async () => {
    const pinCli = await invokeCli(['audio', 'follow', mixClipId, 'pinned', '--json']);
    expect(pinCli.code, pinCli.stderr).toBe(0);

    rev3 = await writeAudioContractRevision(audioLibraryRoot, audioProjectId, {
      revision: 3,
      title: 'Theme',
      durationSec: 2.0,
      sampleRate: 48000,
      loudnessLufs: -14.0,
      mixFreqHz: 587.33,
      stems: { drums: 130 },
    });

    // Reload project (auto-check on load)
    const reloaded = await apiJson(`/api/projects/${projectSlug}`);
    expect(reloaded.status).toBe(200);
    const pinnedClip = reloaded.body.timeline.clips.find((c) => c.id === mixClipId);
    expect(pinnedClip.appLink.follow).toBe('pinned');
    expect(pinnedClip.appLink.revision).toBe(2);
    expect(pinnedClip.appLink.latestRevision).toBe(3);
    expect(pinnedClip.appLink.newerRevisionAvailable).toBe(true);

    const pinnedAsset = reloaded.body.mediaBin.find((a) => a.id === pinnedClip.mediaId);
    expect(pinnedAsset.relPath).toBe(`renders/${audioProjectId}/2/mix.wav`);
    expect(pinnedAsset.sha256).toBe(rev2.mixSha256);

    // Must NOT have emitted an "updated to rev 3" entry
    const rev3Entries = (reloaded.body.changeLog || []).filter((e) =>
      e.summary.includes('updated to rev 3'),
    );
    expect(rev3Entries).toHaveLength(0);
  });

  it('4. flags Music lock as Changed when locked linked audio changes length on rev 4 (auto-refresh on load) without silently retiming', async () => {
    // Lock music to the linked Theme clip and switch follow back to latest
    const lockRes = await apiJson(`/api/projects/${projectSlug}/ops`, {
      method: 'POST',
      json: {
        actor: { kind: 'agent' },
        ops: [
          {
            op: 'set_music_lock',
            track: 'Theme',
            trackPath: `renders/${audioProjectId}/2/mix.wav`,
            startS: 0.5,
            dropFrame: 15,
          },
        ],
      },
    });
    expect(lockRes.status).toBe(200);
    expect(lockRes.body.project.musicLock.state).toBe('locked');

    const unpinCli = await invokeCli(['audio', 'follow', mixClipId, 'latest', '--json']);
    expect(unpinCli.code, unpinCli.stderr).toBe(0);

    // Write rev 4 with changed length: 2.8s vs previous 2.0s (delta 0.8s > 0.05s)
    rev4 = await writeAudioContractRevision(audioLibraryRoot, audioProjectId, {
      revision: 4,
      title: 'Theme',
      durationSec: 2.8,
      sampleRate: 48000,
      loudnessLufs: -14.0,
      mixFreqHz: 659.25,
      stems: { drums: 140 },
    });

    // Reloading the project auto-refreshes follow:latest clip to rev 4!
    const reloaded = await apiJson(`/api/projects/${projectSlug}`);
    expect(reloaded.status).toBe(200);
    const clipAfter = reloaded.body.timeline.clips.find((c) => c.id === mixClipId);
    expect(clipAfter.appLink.revision).toBe(4);
    expect(clipAfter.appLink.durationSec).toBe(2.8);
    expect(clipAfter.appLink.newerRevisionAvailable).toBe(false);

    const assetAfter = reloaded.body.mediaBin.find((a) => a.id === clipAfter.mediaId);
    expect(assetAfter.relPath).toBe(`renders/${audioProjectId}/4/mix.wav`);
    expect(assetAfter.sha256).toBe(rev4.mixSha256);

    // CRITICAL INVARIANT: NEVER silently retime clip or timeline!
    expect(clipAfter.startSec).toBe(0.5);
    expect(clipAfter.inSec).toBe(0.25);
    expect(clipAfter.outSec).toBe(1.75);
    expect(clipAfter.durationSec).toBe(1.5);
    expect(clipAfter.playbackRate).toBe(1);

    // Music lock is flagged as Changed!
    expect(reloaded.body.musicLock.state).toBe('changed');
    expect(reloaded.body.musicLock.changedReason).toContain('2.80s');
    expect(reloaded.body.musicLock.lockedDurationSec).toBe(2.0);

    // ONE plain-English changeLog entry emitted for rev 4
    expect(
      reloaded.body.changeLog.filter((e) => e.summary === 'Theme audio updated to rev 4'),
    ).toHaveLength(1);

    // Lint surfaces music_lock_changed error
    const lintRes = await apiJson(`/api/projects/${projectSlug}/lint`);
    expect(lintRes.status).toBe(200);
    expect(lintRes.body.issues.some((i) => i.code === 'music_lock_changed')).toBe(true);
  });

  it('5. refuses path traversal on project and stem identifiers with 403', async () => {
    const badProject = await apiJson(`/api/projects/${projectSlug}/ops`, {
      method: 'POST',
      json: {
        actor: { kind: 'agent' },
        ops: [
          {
            op: 'link_audio',
            app: 'audio-studio',
            project: '../escape-project',
            libraryRootId,
          },
        ],
      },
    });
    expect(badProject.status).toBe(403);
    expect(badProject.body.code).toBe('path_traversal');

    const badStem = await apiJson(`/api/projects/${projectSlug}/ops`, {
      method: 'POST',
      json: {
        actor: { kind: 'agent' },
        ops: [
          {
            op: 'link_audio',
            app: 'audio-studio',
            project: audioProjectId,
            target: 'stem:../../secret',
            libraryRootId,
          },
        ],
      },
    });
    expect(badStem.status).toBe(403);
    expect(badStem.body.code).toBe('path_traversal');

    const absProject = await apiJson(`/api/projects/${projectSlug}/ops`, {
      method: 'POST',
      json: {
        actor: { kind: 'agent' },
        ops: [
          {
            op: 'link_audio',
            app: 'audio-studio',
            project: '/etc/passwd',
            libraryRootId,
          },
        ],
      },
    });
    expect(absProject.status).toBe(403);
    expect(absProject.body.code).toBe('path_traversal');

    const missingLib = await apiJson(`/api/projects/${projectSlug}/ops`, {
      method: 'POST',
      json: {
        actor: { kind: 'agent' },
        ops: [
          {
            op: 'link_audio',
            app: 'audio-studio',
            project: audioProjectId,
            libraryRootId: 'unconfigured-lib',
          },
        ],
      },
    });
    expect(missingLib.status).toBe(404);
    expect(missingLib.body.code).toBe('library_root_not_found');
  });

  it('6. provides per-subcommand --help for `vs audio`, `link`, `relink`, and `follow`', async () => {
    for (const args of [
      ['audio', '--help'],
      ['audio', 'link', '--help'],
      ['audio', 'relink', '--help'],
      ['audio', 'follow', '--help'],
    ]) {
      const res = await invokeCli(args);
      expect(res.code, `Help failed for ${args.join(' ')}: ${res.stderr}`).toBe(0);
      expect(res.stdout).toContain('Usage: vs audio');
    }
  });

  it('7. accepts real Audio Studio aus.render/1 latest.json object stems ({ name, lane, path }) and resolves both mix and stems', async () => {
    // Exact copy of real Audio Studio aus.render/1 grieg-demo rev 180 latest.json contract
    const realFixture = {
      schema: 'aus.render/1',
      project: 'grieg-demo',
      revision: 180,
      path: 'grieg-demo/180/mix.wav',
      durationSec: 69.406104,
      sampleRate: 48000,
      bitDepth: 24,
      loudnessLufs: -14.892,
      peakDbfs: -1.649,
      stems: [
        { name: 'bass', lane: 'lane1', path: 'grieg-demo/180/stems/bass.wav' },
        { name: 'pad', lane: 'lane2', path: 'grieg-demo/180/stems/pad.wav' },
        { name: 'pluck', lane: 'lane3', path: 'grieg-demo/180/stems/pluck.wav' },
        { name: 'bongo', lane: 'lane4', path: 'grieg-demo/180/stems/bongo.wav' },
        { name: 'drums', lane: 'lane5', path: 'grieg-demo/180/stems/drums.wav' },
      ],
      renderedAt: '2026-12-02T11:44:36.660Z',
      sha256: '7415c15fba7c2bf4ff9ee042a347ac7bd643b2b0668f3aee921fb251dd47d653',
    };

    const projectDir = path.join(audioLibraryRoot, 'renders', 'grieg-demo');
    const revDir = path.join(projectDir, '180');
    const stemsDir = path.join(revDir, 'stems');
    await fsp.mkdir(stemsDir, { recursive: true });
    const mixBuf = makeSineWavBuffer({ durationSec: 1.5, sampleRate: 48000, freqHz: 330 });
    const bassBuf = makeSineWavBuffer({ durationSec: 1.5, sampleRate: 48000, freqHz: 110 });
    await fsp.writeFile(path.join(revDir, 'mix.wav'), mixBuf);
    await fsp.writeFile(path.join(stemsDir, 'bass.wav'), bassBuf);
    await fsp.writeFile(path.join(projectDir, 'latest.json'), JSON.stringify(realFixture, null, 2));

    // Link mix from real aus.render/1 object-stem contract
    const mixLink = await invokeCli([
      'audio',
      'link',
      '--app',
      'audio-studio',
      '--project',
      'grieg-demo',
      '--library',
      libraryRootId,
      '--json',
      '--full',
    ]);
    expect(mixLink.code, mixLink.stderr).toBe(0);
    const mixParsed = JSON.parse(mixLink.stdout);
    expect(mixParsed.ok).toBe(true);
    const griegMixClipId = mixParsed.diff.addedClipIds[0];
    const griegMixClip = mixParsed.project.timeline.clips.find((c) => c.id === griegMixClipId);
    expect(griegMixClip.appLink).toMatchObject({
      kind: 'app-link',
      app: 'audio-studio',
      project: 'grieg-demo',
      target: 'mix',
      revision: 180,
      follow: 'latest',
      libraryRootId,
    });
    const griegMixAsset = mixParsed.project.mediaBin.find((a) => a.id === griegMixClip.mediaId);
    expect(griegMixAsset.relPath).toBe('renders/grieg-demo/180/mix.wav');

    // Link individual stem:bass preserving object stem name/lane/path contract
    const stemLink = await invokeCli([
      'audio',
      'link',
      '--app',
      'audio-studio',
      '--project',
      'grieg-demo',
      '--stem',
      'bass',
      '--pinned',
      '--library',
      libraryRootId,
      '--json',
      '--full',
    ]);
    expect(stemLink.code, stemLink.stderr).toBe(0);
    const stemParsed = JSON.parse(stemLink.stdout);
    expect(stemParsed.ok).toBe(true);
    const griegStemClipId = stemParsed.diff.addedClipIds[0];
    const griegStemClip = stemParsed.project.timeline.clips.find((c) => c.id === griegStemClipId);
    expect(griegStemClip.appLink).toMatchObject({
      kind: 'app-link',
      app: 'audio-studio',
      project: 'grieg-demo',
      target: 'stem:bass',
      revision: 180,
      follow: 'pinned',
      libraryRootId,
    });
    const griegStemAsset = stemParsed.project.mediaBin.find((a) => a.id === griegStemClip.mediaId);
    expect(griegStemAsset.relPath).toBe('renders/grieg-demo/180/stems/bass.wav');

    // Honour on-demand stems & silent: true (path: null / omitted) without schema failure
    const silentRevFixture = {
      ...realFixture,
      revision: 181,
      path: 'grieg-demo/181/mix.wav',
      stems: [
        { name: 'bass', lane: 'lane1', path: null, silent: true },
        { name: 'drums', lane: 'lane5', path: 'grieg-demo/181/stems/drums.wav' },
      ],
    };
    const rev181Dir = path.join(projectDir, '181');
    await fsp.mkdir(rev181Dir, { recursive: true });
    await fsp.writeFile(path.join(rev181Dir, 'mix.wav'), mixBuf);
    await fsp.writeFile(path.join(projectDir, 'latest.json'), JSON.stringify(silentRevFixture, null, 2));

    // Silent stem returns typed 409 audio_stem_silent instead of invalid_audio_contract
    const silentStemAttempt = await apiJson(`/api/projects/${projectSlug}/ops`, {
      method: 'POST',
      json: {
        actor: { kind: 'agent' },
        ops: [
          {
            op: 'link_audio',
            app: 'audio-studio',
            project: 'grieg-demo',
            target: 'stem:bass',
            libraryRootId,
          },
        ],
      },
    });
    expect(silentStemAttempt.status).toBe(409);
    expect(silentStemAttempt.body.code).toBe('audio_stem_silent');

    // Unmaterialized on-demand stem (mix-only autosave/preview render) returns typed 404 audio_stem_not_materialized
    const missingStemAttempt = await apiJson(`/api/projects/${projectSlug}/ops`, {
      method: 'POST',
      json: {
        actor: { kind: 'agent' },
        ops: [
          {
            op: 'link_audio',
            app: 'audio-studio',
            project: 'grieg-demo',
            target: 'stem:drums',
            libraryRootId,
          },
        ],
      },
    });
    expect(missingStemAttempt.status).toBe(404);
    expect(missingStemAttempt.body.code).toBe('audio_stem_not_materialized');
  });
});
