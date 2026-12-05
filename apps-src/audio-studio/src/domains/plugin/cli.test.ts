import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { template } from './dev';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import pluginModule from './server';
import cli from './cli.mjs';
import type { ServerContext } from '../../shared/contract';

let dir = '';
afterEach(async () => { if (dir) await fs.rm(dir, { recursive: true, force: true }); });
describe('plugin CLI and routes', () => {
  it('lists installed parameter ranges when requested', async () => {
    let output = '';
    const api = { get: async () => ({ plugins: [{ pin: { id: 'fx', version: '1', sha256: 'abc' }, descriptor: { kind: 'effect', license: 'MIT', parameters: [{ id: 'gain', min: 0, max: 1, default: 0.5 }] } }] }), print: (_value: unknown, format: () => string) => { output = format(); } };
    await cli.nouns.plugin.verbs.ls.run({ flags: { params: true } }, api);
    expect(output).toContain('gain: 0.5 [0..1]');
  });
  it('does not treat --trust=false as consent', async () => {
    const api = { cwd: '.', fail: (message: string) => { throw new Error(message); }, post: vi.fn() };
    await expect(cli.nouns.plugin.verbs.add.run({ _: ['https://example.invalid/plugin.json'], flags: { trust: 'false' } }, api)).rejects.toThrow(/--trust/);
    expect(api.post).not.toHaveBeenCalled();
  });
  it('requires explicit trust before fetching an uncurated URL', async () => {
    const app = new Hono(); pluginModule.routes!(app, { config: { workspaceDir: '.' } } as ServerContext);
    app.onError((error, c) => c.json({ message: error.message }, 400));
    const response = await app.request('/plugins', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ source: 'https://example.invalid/plugin.json' }) });
    expect(response.status).toBe(400);
    expect((await response.json()).message).toMatch(/--trust/);
  });
  it('adds, lists, inspects parameters, and removes a version', async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'aus-plugin-cli-'));
    const source = path.join(dir, 'source'); await fs.mkdir(source);
    const bytes = template('effect', 'test');
    await fs.writeFile(path.join(source, 'processor.js'), bytes);
    const file = path.join(source, 'plugin.json');
    await fs.writeFile(file, JSON.stringify({ id: 'test', version: '1', name: 'Test', kind: 'effect', format: 'wam2-single-processor', processor: 'processor.js', processorName: 'test', parameters: [{ id: 'gain', name: 'Gain', min: 0, max: 1, default: 0.5 }], state: {}, license: 'MIT', componentLicenses: { 'processor.js': ['MIT'] }, files: { 'processor.js': createHash('sha256').update(bytes).digest('hex') } }));
    const app = new Hono(); pluginModule.routes!(app, { config: { workspaceDir: dir } } as ServerContext);
    let last: any;
    const request = async (method: string, route: string, body?: unknown) => {
      const response = await app.request(`/${route}`, { method, ...(body ? { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } } : {}) });
      expect(response.ok).toBe(true); return response.json();
    };
    const api = { cwd: dir, post: (r: string, b: unknown) => request('POST', r, b), get: (r: string) => request('GET', r), del: (r: string) => request('DELETE', r), print: (value: unknown) => { last = value; }, fail: (message: string) => { throw new Error(message); } };
    const verbs = cli.nouns.plugin.verbs;
    await verbs.add.run({ _: [file] }, api); expect(last.pin.id).toBe('test');
    await verbs.ls.run({}, api); expect(last.plugins).toHaveLength(1);
    await verbs.info.run({ _: ['test'] }, api); expect(last.plugins[0].descriptor.parameters[0].id).toBe('gain');
    await verbs.rm.run({ _: ['test', '1'] }, api); expect(last.removed).toBe(true);
    await verbs.ls.run({}, api); expect(last.plugins).toEqual([]);
    await verbs.search.run({ _: ['saturator'] }, api); expect(last.plugins[0].name).toBe('studio-saturator');
    await verbs.add.run({ _: ['studio-saturator'], flags: {} }, api); expect(last.pin.id).toBe('studio-saturator');
    const resource = await app.request(`/plugins/studio-saturator/${last.pin.version}/resource/processor.js?sha256=${last.pin.sha256}`);
    expect(resource.status).toBe(200); expect(resource.headers.get('content-type')).toContain('javascript');
    await verbs.probe.run({ _: ['studio-saturator'], flags: { dur: '0.1', params: 'gain=0.5' } }, api); expect(last.waveform).toMatch(/waveform\.png$/);
    await verbs.new.run({ _: ['synth'], flags: { kind: 'instrument' } }, api); expect(last.path).toContain('synth');
    await verbs.build.run({ _: ['synth'] }, api); expect(last.pin.id).toBe('synth');
  });
});
