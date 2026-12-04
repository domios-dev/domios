import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startServer } from '../server/index.mjs';
import { formatSourceTransportLine } from '../server/projects.mjs';
import {
  HttpApiTransport,
  LocalProcessTransport,
  MeshPeerTransport,
  OpenHandleTransport,
  createGenerationTransport,
} from '../server/adapters/transport.mjs';
import { createComfyUiWorkflowAdapter } from '../server/adapters/comfyui-workflow.mjs';
import { createHttpJobQueueAdapter } from '../server/adapters/http-job-queue.mjs';

async function startFakeRenderServer() {
  const jobs = new Map();
  const requests = [];

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const rawBody = Buffer.concat(chunks).toString('utf8');
    let body = {};
    try {
      body = rawBody ? JSON.parse(rawBody) : {};
    } catch {
      body = {};
    }
    requests.push({
      method: req.method,
      pathname: url.pathname,
      meshPeerHeader: req.headers['x-domios-mesh-peer'] || null,
      body,
    });

    const json = (status, data) => {
      const payload = JSON.stringify(data);
      res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': String(Buffer.byteLength(payload)),
      });
      res.end(payload);
    };

    // Strip optional /worker prefix for mesh-routed URLs
    const cleanPath = url.pathname.replace(/^\/worker/, '');

    if (req.method === 'POST' && cleanPath === '/jobs') {
      const jobId = `job_${jobs.size + 1}`;
      jobs.set(jobId, {
        id: jobId,
        status: 'running',
        progress: 50,
        eta: 12,
        outputs: [{ url: `/outputs/${jobId}.mp4` }],
        cancelled: false,
      });
      return json(200, { jobId, status: 'queued', queuePosition: 0, eta: 18 });
    }

    const pollMatch = cleanPath.match(/^\/jobs\/([^/]+)$/);
    if (req.method === 'GET' && pollMatch) {
      const job = jobs.get(decodeURIComponent(pollMatch[1]));
      if (!job) return json(404, { error: 'not found' });
      const next = { ...job };
      if (job.status === 'running') {
        job.status = 'done';
        job.progress = 100;
      }
      return json(200, next);
    }

    const cancelMatch = cleanPath.match(/^\/jobs\/([^/]+)\/cancel$/);
    if (req.method === 'POST' && cancelMatch) {
      const job = jobs.get(decodeURIComponent(cancelMatch[1]));
      if (!job) return json(404, { error: 'not found' });
      job.cancelled = true;
      job.status = 'cancelled';
      return json(200, { ok: true, status: 'cancelled' });
    }

    if (req.method === 'POST' && cleanPath === '/prompt') {
      const promptId = `prompt_${jobs.size + 1}`;
      jobs.set(promptId, { promptId, body, completed: true });
      return json(200, { prompt_id: promptId, number: 1 });
    }

    const histMatch = cleanPath.match(/^\/history\/([^/]+)$/);
    if (req.method === 'GET' && histMatch) {
      const pid = decodeURIComponent(histMatch[1]);
      if (!jobs.has(pid)) return json(404, {});
      return json(200, {
        [pid]: {
          status: { completed: true },
          outputs: { '9': { videos: [{ filename: `${pid}.mp4` }] } },
        },
      });
    }

    if (req.method === 'POST' && cleanPath === '/interrupt') {
      return json(200, { ok: true });
    }

    return json(404, { error: 'unknown route' });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const origin = `http://127.0.0.1:${addr.port}`;
  const close = () => new Promise((resolve) => server.close(() => resolve()));

  return { origin, requests, close };
}

describe('Unified GenerationTransport (local, http, mesh, handle) & Source Provenance', () => {
  let tempRoot;
  let fakeRemote;
  let studioSrv;

  beforeAll(async () => {
    tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'vs-transport-test-'));
    fakeRemote = await startFakeRenderServer();
    studioSrv = await startServer({
      host: '127.0.0.1',
      port: 0,
      workspaceDir: tempRoot,
      projectsDir: path.join(tempRoot, 'projects'),
      keepaliveMs: 30_000,
    });
  }, 30_000);

  afterAll(async () => {
    await Promise.allSettled([studioSrv?.close(), fakeRemote?.close()]);
    if (tempRoot) {
      await fsp.rm(tempRoot, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('formats exact "Via ..." source transport provenance lines for all 4 kinds', () => {
    const localT = createGenerationTransport({
      transportKind: 'local',
      label: 'workstation-cli',
      dropDir: path.join(tempRoot, 'drop-fmt'),
    });
    const httpT = createGenerationTransport({
      transportKind: 'http',
      name: 'Studio Worker A',
      address: fakeRemote.origin,
    });
    const meshT = createGenerationTransport({
      transportKind: 'mesh',
      address: 'mesh://peer-north/worker',
    });
    const handleT = createGenerationTransport({
      transportKind: 'handle',
      agentTab: 'bridge-tab-01',
    });

    expect(localT).toBeInstanceOf(LocalProcessTransport);
    expect(httpT).toBeInstanceOf(HttpApiTransport);
    expect(meshT).toBeInstanceOf(MeshPeerTransport);
    expect(handleT).toBeInstanceOf(OpenHandleTransport);

    expect(localT.describeSource()).toBe('Via local process · workstation-cli');
    expect(httpT.describeSource()).toBe('Via HTTP API · Studio Worker A');
    expect(meshT.describeSource()).toBe('Via mesh peer · peer-north');
    expect(handleT.describeSource()).toBe('Via handle · bridge-tab-01');

    expect(formatSourceTransportLine(localT.getSourceTransport())).toBe('Via local process · workstation-cli');
    expect(formatSourceTransportLine(httpT.getSourceTransport())).toBe('Via HTTP API · Studio Worker A');
    expect(formatSourceTransportLine(meshT.getSourceTransport())).toBe('Via mesh peer · peer-north');
    expect(formatSourceTransportLine(handleT.getSourceTransport())).toBe('Via handle · bridge-tab-01');
  });

  it('1. LocalProcessTransport: handles file-drop submit/poll/cancel and local process execution in temp dir', async () => {
    const dropDir = path.join(tempRoot, 'local-drop');
    const transport = createGenerationTransport({
      transportKind: 'local',
      label: 'local-file-drop',
      address: `local://${dropDir}`,
    });

    expect(transport.kind).toBe('local');
    expect(transport.describeSource()).toBe('Via local process · local-file-drop');

    // Submit writes request file atomically
    const sub = await transport.submit({
      jobId: 'local_job_1',
      payload: { prompt: 'synthetic prism study', seed: 42 },
    });
    expect(sub.ok).toBe(true);
    expect(sub.status).toBe('queued');
    expect(sub.remoteJobId).toBe('local_job_1');
    expect(sub.sourceTransport).toEqual({ kind: 'local', label: 'local-file-drop' });

    const reqDisk = JSON.parse(await fsp.readFile(path.join(dropDir, 'local_job_1.request.json'), 'utf8'));
    expect(reqDisk.payload.seed).toBe(42);

    // Status sidecar updates progress
    await fsp.writeFile(
      path.join(dropDir, 'local_job_1.status.json'),
      JSON.stringify({ status: 'running', progress: 60, eta: 4 }),
      'utf8',
    );
    const pollMid = await transport.poll('local_job_1');
    expect(pollMid.ok).toBe(true);
    expect(pollMid.status).toBe('running');
    expect(pollMid.progress).toBe(60);

    // Result sidecar completes job cleanly
    await fsp.writeFile(
      path.join(dropDir, 'local_job_1.result.json'),
      JSON.stringify({ status: 'done', progress: 100, outputPath: path.join(dropDir, 'out.mp4') }),
      'utf8',
    );
    const pollDone = await transport.poll('local_job_1');
    expect(pollDone.ok).toBe(true);
    expect(pollDone.status).toBe('done');
    expect(pollDone.progress).toBe(100);
    expect(pollDone.outputs[0].path).toContain('out.mp4');

    // Cancel writes cancel marker cleanly
    const cancelRes = await transport.cancel('local_job_1');
    expect(cancelRes.ok).toBe(true);
    expect(cancelRes.status).toBe('cancelled');
    const cancelDisk = JSON.parse(await fsp.readFile(path.join(dropDir, 'local_job_1.cancel.json'), 'utf8'));
    expect(cancelDisk.jobId).toBe('local_job_1');

    // Also verify local child process execution (no arbitrary sleeps — await close event deterministically)
    const procDropDir = path.join(tempRoot, 'local-proc');
    const procTransport = createGenerationTransport({
      transportKind: 'local',
      label: 'node-worker',
      dropDir: procDropDir,
      command: process.execPath,
      args: [
        '-e',
        'const fs=require("fs"),p=require("path"); fs.writeFileSync(p.join(process.env.VS_GENERATION_DROP_DIR, process.env.VS_GENERATION_JOB_ID+".result.json"), JSON.stringify({status:"done",outputPath:"proc-out.mp4"}));',
      ],
    });
    const procSub = await procTransport.submit({ jobId: 'proc_job_1', payload: { test: true } });
    expect(procSub.ok).toBe(true);
    const child = procTransport.processes.get('proc_job_1');
    if (child && child.exitCode === null) {
      await new Promise((resolve) => child.once('close', resolve));
    }
    const procPoll = await procTransport.poll('proc_job_1');
    expect(procPoll.status).toBe('done');
    expect(procPoll.outputs[0].path).toBe('proc-out.mp4');
  });

  it('2. HttpApiTransport: routes submit/poll/cancel via in-process HTTP server and maps unreachable to waiting_for_node', async () => {
    const node = {
      id: 'node_http_1',
      name: 'Render Queue Alpha',
      address: fakeRemote.origin,
      transportKind: 'http',
    };
    const transport = createGenerationTransport(node);
    expect(transport.kind).toBe('http');
    expect(transport.describeSource()).toBe('Via HTTP API · Render Queue Alpha');

    // Direct transport + HttpJobQueueAdapter + ComfyUiWorkflowAdapter
    const jobQueueAdapter = createHttpJobQueueAdapter();
    const manifest = {
      id: 'synth-queue',
      version: '1.0.0',
      parameters: [{ id: 'steps', default: 20 }],
      transport: {
        kind: 'http-job-queue',
        submitPath: '/jobs',
        statusPath: '/jobs/{id}',
        cancelPath: '/jobs/{id}/cancel',
      },
    };
    const sub = await jobQueueAdapter.submit({ manifest, node, inputs: { prompt: 'grid' }, params: {} });
    expect(sub.ok).toBe(true);
    expect(sub.remoteJobId).toBeTruthy();
    expect(sub.sourceTransport).toEqual({
      kind: 'http',
      label: 'Render Queue Alpha',
      nodeName: 'Render Queue Alpha',
    });

    const p1 = await jobQueueAdapter.poll({ manifest, node, remoteJobId: sub.remoteJobId });
    expect(p1.status).toBe('running');
    expect(p1.progress).toBe(50);

    const p2 = await jobQueueAdapter.poll({ manifest, node, remoteJobId: sub.remoteJobId });
    expect(p2.status).toBe('done');
    expect(p2.progress).toBe(100);

    const cancel = await jobQueueAdapter.cancel({ manifest, node, remoteJobId: sub.remoteJobId });
    expect(cancel.ok).toBe(true);
    expect(cancel.status).toBe('cancelled');

    // ComfyUI adapter over same unified HttpApiTransport
    const comfyAdapter = createComfyUiWorkflowAdapter();
    const comfyManifest = {
      id: 'synth-comfy',
      version: '1.0.0',
      parameters: [{ id: 'cfg', default: 6.5 }],
      transport: {
        kind: 'comfyui-workflow',
        submitPath: '/prompt',
        statusPath: '/history/{id}',
        cancelPath: '/interrupt',
        fieldMappings: { 'params.cfg': ['1', 'inputs', 'cfg'] },
      },
    };
    const cSub = await comfyAdapter.submit({
      manifest: comfyManifest,
      node,
      workflowTemplate: { '1': { inputs: {} } },
    });
    expect(cSub.ok).toBe(true);
    expect(cSub.promptGraph['1'].inputs.cfg).toBe(6.5);
    const cPoll = await comfyAdapter.poll({ manifest: comfyManifest, node, remoteJobId: cSub.remoteJobId });
    expect(cPoll.status).toBe('done');
    expect(cPoll.outputs[0].filename).toBe(`${cSub.remoteJobId}.mp4`);

    // Unreachable HTTP node maps to waiting_for_node (never failed)
    const offlineTransport = createGenerationTransport(
      { name: 'Offline Node', address: 'http://127.0.0.1:1', transportKind: 'http' },
      {
        fetchImpl: async () => {
          const err = new Error('connect ECONNREFUSED');
          err.code = 'ECONNREFUSED';
          throw err;
        },
      },
    );
    const offlineRes = await offlineTransport.submit({ body: {} });
    expect(offlineRes.ok).toBe(false);
    expect(offlineRes.status).toBe('waiting_for_node');
  });

  it('3. MeshPeerTransport: resolves mesh://<peer>/... URLs to fake in-process server with peer header & provenance', async () => {
    const meshNode = {
      id: 'node_mesh_1',
      name: 'North Mesh Worker',
      address: 'mesh://peer-north/worker',
      transportKind: 'mesh',
    };
    const resolveMeshUrl = (_meshUrl, { peer, pathname }) => {
      if (peer === 'peer-north') return `${fakeRemote.origin}${pathname}`;
      return '';
    };

    const transport = createGenerationTransport(meshNode, { resolveMeshUrl });
    expect(transport.kind).toBe('mesh');
    expect(transport.describeSource()).toBe('Via mesh peer · peer-north');

    const adapter = createHttpJobQueueAdapter({ resolveMeshUrl });
    const manifest = {
      id: 'synth-mesh-engine',
      version: '1.0.0',
      parameters: [],
      transport: {
        kind: 'http-job-queue',
        submitPath: '/jobs',
        statusPath: '/jobs/{id}',
        cancelPath: '/jobs/{id}/cancel',
      },
    };

    const sub = await adapter.submit({ manifest, node: meshNode, inputs: { prompt: 'mesh-shot' } });
    expect(sub.ok).toBe(true);
    expect(sub.sourceTransport).toEqual({
      kind: 'mesh',
      label: 'peer-north',
      peer: 'peer-north',
      nodeName: 'North Mesh Worker',
    });
    expect(fakeRemote.requests.some((r) => r.meshPeerHeader === 'peer-north')).toBe(true);

    const poll1 = await adapter.poll({ manifest, node: meshNode, remoteJobId: sub.remoteJobId });
    expect(poll1.status).toBe('running');
    const poll2 = await adapter.poll({ manifest, node: meshNode, remoteJobId: sub.remoteJobId });
    expect(poll2.status).toBe('done');

    const cancel = await adapter.cancel({ manifest, node: meshNode, remoteJobId: sub.remoteJobId });
    expect(cancel.ok).toBe(true);
    expect(cancel.status).toBe('cancelled');

    // Unresolvable mesh peer maps cleanly to waiting_for_node
    const unknownMesh = createGenerationTransport({
      address: 'mesh://missing-peer/worker',
      transportKind: 'mesh',
    });
    const waitRes = await unknownMesh.submit({ body: {} });
    expect(waitRes.ok).toBe(false);
    expect(waitRes.status).toBe('waiting_for_node');
  });

  it('4. OpenHandleTransport: pushes progress/liveThumbnail/completed/failed through POST /handles with ZERO polling and sets sourceTransport across project & library', async () => {
    const createRes = await fetch(`${studioSrv.origin}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ slug: 'handle-push-demo', title: 'Handle Push Demo' }),
    });
    expect(createRes.status).toBe(201);

    // Confirm config persists transportKind for all 4 kinds cleanly
    const patchCfgRes = await fetch(`${studioSrv.origin}/api/config`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        renderNodes: [
          { id: 'rn_local', name: 'Local Drop', address: `local://${path.join(tempRoot, 'local-drop')}`, transportKind: 'local' },
          { id: 'rn_http', name: 'HTTP Node', address: fakeRemote.origin, transportKind: 'http' },
          { id: 'rn_mesh', name: 'Mesh Node', address: 'mesh://peer-north/worker', transportKind: 'mesh' },
          { id: 'rn_handle', name: 'Handle Bridge', address: 'handle://bridge-agent', transportKind: 'handle' },
        ],
      }),
    });
    expect(patchCfgRes.status).toBe(200);
    const cfgJson = await (await fetch(`${studioSrv.origin}/api/config`)).json();
    expect(cfgJson.config.renderNodes.map((n) => n.transportKind)).toEqual(['local', 'http', 'mesh', 'handle']);

    const pushHandle = async (payload, meta = { senderTabId: 'tab_bridge', senderTabTitle: 'render-bridge' }) => {
      const res = await fetch(`${studioSrv.origin}/api/projects/handle-push-demo/handles`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ handle: 'generation', payload, meta }),
      });
      expect(res.status).toBe(200);
      return res.json();
    };

    // 1. Add generation via open handle
    const added = await pushHandle({
      action: 'add',
      clipId: 'clip_handle_1',
      generationId: 'gen_handle_1',
      name: 'Bridge Shot 01',
      engineId: 'synth-prism',
      durationSec: 4,
    });
    expect(added.ok).toBe(true);
    expect(added.pollingRequired).toBe(false);
    expect(added.sourceTransport).toEqual({
      kind: 'handle',
      label: 'render-bridge',
      agentTab: 'render-bridge',
    });

    // 2. Push progress event (zero polling)
    const prog = await pushHandle({
      type: 'progress',
      clipId: 'clip_handle_1',
      generationId: 'gen_handle_1',
      progress: 45,
      eta: 8,
    });
    expect(prog.ok).toBe(true);

    // 3. Push liveThumbnail event
    const thumb = await pushHandle({
      type: 'liveThumbnail',
      clipId: 'clip_handle_1',
      generationId: 'gen_handle_1',
      liveThumbnail: 'thumbs/live-preview.jpg',
    });
    expect(thumb.ok).toBe(true);

    // 4. Push completed event -> creates take + generated media asset with sourceTransport
    const done = await pushHandle({
      type: 'completed',
      clipId: 'clip_handle_1',
      generationId: 'gen_handle_1',
      takeId: 'take_handle_1',
      mediaPath: 'media/handle-shot-01.mp4',
      thumbPath: 'thumbs/handle-shot-01.jpg',
      durationSec: 4,
    });
    expect(done.ok).toBe(true);

    // 5. Push add + failed on a second clip
    await pushHandle({ action: 'add', clipId: 'clip_handle_2', generationId: 'gen_handle_2', name: 'Bridge Shot 02' });
    const failed = await pushHandle({
      type: 'failed',
      clipId: 'clip_handle_2',
      generationId: 'gen_handle_2',
      reason: 'out of memory on external worker',
    });
    expect(failed.ok).toBe(true);

    // Verify ZERO studio polling occurred
    expect(studioSrv.openHandleTransport.supportsPolling).toBe(false);
    expect(studioSrv.openHandleTransport.pollRequests).toBe(0);

    // Verify project state has sourceTransport on generation, take, and media asset
    const proj = await (await fetch(`${studioSrv.origin}/api/projects/handle-push-demo`)).json();
    const clip1 = proj.timeline.clips.find((c) => c.id === 'clip_handle_1');
    expect(clip1.generation.status).toBe('done');
    expect(clip1.generation.progress).toBe(100);
    expect(clip1.generation.thumbPath).toBe('thumbs/handle-shot-01.jpg');
    expect(clip1.generation.sourceTransport).toEqual({
      kind: 'handle',
      label: 'render-bridge',
      agentTab: 'render-bridge',
    });
    expect(clip1.takes).toHaveLength(1);
    expect(clip1.takes[0].id).toBe('take_handle_1');
    expect(clip1.takes[0].sourceTransport).toEqual({
      kind: 'handle',
      label: 'render-bridge',
      agentTab: 'render-bridge',
    });

    const clip2 = proj.timeline.clips.find((c) => c.id === 'clip_handle_2');
    expect(clip2.generation.status).toBe('failed');
    expect(clip2.generation.reason).toBe('out of memory on external worker');

    // Verify GET /api/projects/:slug/library includes sourceTransport on every item, generation, and take
    const libRes = await fetch(`${studioSrv.origin}/api/projects/handle-push-demo/library`);
    expect(libRes.status).toBe(200);
    const lib = await libRes.json();
    expect(lib.items.length).toBeGreaterThan(0);
    for (const item of lib.items) {
      expect(item.sourceTransport).toBeDefined();
      expect(['local', 'http', 'mesh', 'handle']).toContain(item.sourceTransport.kind);
    }
    const genItem = lib.items.find((i) => i.relPath === 'media/handle-shot-01.mp4');
    expect(genItem).toBeDefined();
    expect(genItem.sourceTransport).toEqual({
      kind: 'handle',
      label: 'render-bridge',
      agentTab: 'render-bridge',
    });
    expect(genItem.generation.sourceTransport).toEqual({
      kind: 'handle',
      label: 'render-bridge',
      agentTab: 'render-bridge',
    });
    expect(genItem.takes[0].sourceTransport).toEqual({
      kind: 'handle',
      label: 'render-bridge',
      agentTab: 'render-bridge',
    });
    expect(formatSourceTransportLine(genItem.sourceTransport)).toBe('Via handle · render-bridge');
  });
});
