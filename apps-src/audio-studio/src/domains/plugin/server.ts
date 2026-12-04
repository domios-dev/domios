import type { Hono } from 'hono';
import { installBundledPlugin } from './bundled';
import type { DomainModule, ServerContext } from '../../shared/contract';
import { BadRequestError, NotFoundError } from '../../../server/ops-engine';
import { buildPluginProject, createPluginProject } from './dev';
import { installCurated, searchRegistry } from './registry';
import { probePlugin } from './probe';
import { installPlugin, listPlugins, removePlugin, readPluginSync, loadPluginResources } from './store';

function routes(api: Hono, ctx: ServerContext) {
  api.get('/plugins', async (c) => c.json({ plugins: await listPlugins(ctx.config.workspaceDir) }));
  api.get('/plugin-registry', (c) => c.json({ plugins: searchRegistry(c.req.query('q') ?? '') }));
  api.post('/plugins', async (c) => {
    const body = await c.req.json().catch(() => null);
    if (!body || typeof body.source !== 'string' || !body.source.trim()) throw new BadRequestError('invalid_plugin_source', 'A plugin descriptor path or URL is required.');
    if (body.curated === true) {
      try { return c.json(await installCurated(ctx.config.workspaceDir, body.source), 201); }
      catch (e) { throw new BadRequestError('plugin_install_refused', (e as Error).message); }
    }
    if (/^https?:\/\//i.test(body.source) && body.trust !== true) throw new BadRequestError('plugin_trust_required', 'Uncurated URLs require --trust: Node permissions do not prevent network access or protect against malicious code.');
    try { return c.json(await installPlugin(ctx.config.workspaceDir, body.source), 201); }
    catch (e) { throw new BadRequestError('plugin_install_refused', (e as Error).message); }
  });
  api.post('/plugin-probe', async (c) => {
    const body = await c.req.json().catch(() => null);
    if (!body || typeof body.target !== 'string') throw new BadRequestError('invalid_probe', 'A plugin id or lane is required.');
    try {
      const doc = typeof body.project === 'string' ? await ctx.store.get(body.project) : undefined;
      return c.json(await probePlugin(ctx.config.workspaceDir, body.target, { doc, note: body.note, duration: body.duration, params: body.params }));
    } catch (e) { throw new BadRequestError('plugin_probe_refused', (e as Error).message); }
  });
  api.post('/plugins-bundled/:name/install', async (c) => {
    try { return c.json(await installBundledPlugin(ctx.config.workspaceDir, c.req.param('name')), 201); }
    catch (e) { throw new BadRequestError('plugin_build_refused', (e as Error).message); }
  });
  api.post('/plugins-dev', async (c) => {
    const body = await c.req.json().catch(() => null);
    if (!body || typeof body.name !== 'string' || !['instrument', 'effect'].includes(body.kind)) throw new BadRequestError('invalid_plugin_project', 'Provide a name and kind (instrument or effect).');
    try { return c.json(await createPluginProject(ctx.config.workspaceDir, body.name, body.kind), 201); }
    catch (e) { throw new BadRequestError('plugin_create_refused', (e as Error).message); }
  });
  api.post('/plugins-dev/:name/build', async (c) => {
    try { return c.json(await buildPluginProject(ctx.config.workspaceDir, c.req.param('name')), 201); }
    catch (e) { throw new BadRequestError('plugin_build_refused', (e as Error).message); }
  });
  api.get('/plugins/:id/:version/resource/:name', async (c) => {
    const pin = { id: c.req.param('id'), version: c.req.param('version'), sha256: c.req.query('sha256') ?? '' };
    try {
      const plugin = await loadPluginResources(ctx.config.workspaceDir, pin);
      const name = c.req.param('name'), bytes = plugin.resources[name];
      if (!bytes || (name !== plugin.descriptor.processor && !name.endsWith('.wasm'))) throw new Error('Resource not found.');
      return new Response(bytes as BodyInit, { headers: { 'Content-Type': name.endsWith('.wasm') ? 'application/wasm' : 'text/javascript; charset=utf-8', 'Cache-Control': 'private, max-age=31536000, immutable', 'X-Content-Type-Options': 'nosniff' } });
    } catch (e) { throw new BadRequestError('plugin_resource_refused', (e as Error).message); }
  });
  api.get('/plugins/:id', async (c) => {
    const plugins = (await listPlugins(ctx.config.workspaceDir)).filter((p) => p.pin.id === c.req.param('id'));
    if (!plugins.length) throw new NotFoundError('plugin_not_found', 'Plugin not found.');
    return c.json({ plugins });
  });
  api.delete('/plugins/:id/:version', async (c) => {
    try { await removePlugin(ctx.config.workspaceDir, c.req.param('id'), c.req.param('version')); }
    catch (e) { throw new BadRequestError('plugin_remove_refused', (e as Error).message); }
    return c.json({ removed: true });
  });
}
const pluginModule: DomainModule = { id: 'plugin', routes, init(ctx) { ctx.services['plugin.resolve'] = (pin) => readPluginSync(ctx.config.workspaceDir, pin); } };
export default pluginModule;
