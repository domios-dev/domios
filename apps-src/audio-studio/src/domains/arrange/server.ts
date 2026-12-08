import { existsSync, readFileSync } from 'node:fs';
import { musicChangedBetween } from '../../../server/changelog';
import { join } from 'node:path';
import type { DomainModule, RenderManifest, ServerContext } from '../../shared/contract';
import { applyArrangementText } from './core/apply';
import { printArrangement, type DetailLevel, type PrintOptions, type RenderStateInfo } from './core/print';
import { arrangeOps } from './ops';

async function readRenderState(ctx: ServerContext, slug: string, liveRevision: number): Promise<RenderStateInfo | undefined> {
  const latestPath = join(ctx.config.renderRoot, slug, 'latest.json');
  if (!existsSync(latestPath)) return undefined;
  try {
    const manifest = JSON.parse(readFileSync(latestPath, 'utf8')) as RenderManifest;
    let savedRev = manifest.revision;
    const savesPath = join(ctx.store.dir(slug), 'saves.json');
    if (existsSync(savesPath)) {
      try {
        const saves = JSON.parse(readFileSync(savesPath, 'utf8')) as Array<{ revision: number }>;
        if (Array.isArray(saves) && saves.length > 0) {
          savedRev = saves[saves.length - 1].revision;
        }
      } catch {
        // ignore malformed saves.json
      }
    }
    const status: RenderStateInfo['status'] =
      !(await musicChangedBetween(ctx.store.dir(slug), manifest.revision, liveRevision)) ? 'current' : 'stale';
    return {
      savedRev,
      renderRev: manifest.revision,
      status,
      mixPath: manifest.path,
    };
  } catch {
    return undefined;
  }
}

function parseBarsQuery(raw: string | undefined): [number, number] | undefined | 'invalid' {
  if (!raw) return undefined;
  const m = /^(\d+)\.\.(\d+)$/.exec(raw.trim());
  if (!m) return 'invalid';
  return [Number(m[1]), Number(m[2])];
}

const VALID_DETAILS = new Set<DetailLevel>(['overview', 'arrangement', 'full']);
const VALID_STATUSES = new Set(['open', 'answered', 'resolved']);

const arrangeModule: DomainModule = {
  id: 'arrange',
  ops: arrangeOps,

  init(ctx: ServerContext) {
    // Track ask_created events emitted elsewhere so we never double-emit
    const recentAskEvents = new Set<string>();
    ctx.events.on('ask_created', (e) => {
      recentAskEvents.add(`${e.project}:${e.askId}`);
    });
    ctx.events.on('ops_applied', (e) => {
      for (const id of e.diff.added) {
        if (!id.startsWith('ask')) continue;
        const key = `${e.project}:${id}`;
        if (recentAskEvents.has(key)) {
          recentAskEvents.delete(key);
          continue;
        }
        ctx.events.emit({ type: 'ask_created', project: e.project, askId: id });
      }
    });
  },

  routes(api, ctx) {
    // GET /projects/:slug/asks?status=
    api.get('/projects/:slug/asks', async (c) => {
      const slug = c.req.param('slug');
      const status = c.req.query('status');
      if (status && !VALID_STATUSES.has(status)) {
        return c.json(
          { error: 'invalid_value', message: `Invalid status "${status}"; expected open, answered, or resolved.` },
          400,
        );
      }
      try {
        const doc = await ctx.store.get(slug);
        const allAsks = await ctx.store.getAsks(slug);
        const asks = status ? allAsks.filter((cm) => cm.status === status) : allAsks;
        return c.json({ project: doc.slug, revision: doc.revision, sig: doc.tempo.sig, asks });
      } catch (err) {
        return c.json(
          { error: 'unknown_id', message: err instanceof Error ? err.message : `Project "${slug}" not found.` },
          404,
        );
      }
    });

    // GET /projects/:slug/text/arrangement?detail=&bars=&lane=&pattern=&section=&page=&max_lines=&max_chars=&no_degrade=&show=&format=
    api.get('/projects/:slug/text/arrangement', async (c) => {
      const slug = c.req.param('slug');
      let doc;
      try {
        doc = await ctx.store.get(slug);
      } catch (err) {
        return c.json(
          { error: 'unknown_id', message: err instanceof Error ? err.message : `Project "${slug}" not found.` },
          404,
        );
      }

      const detailParam = c.req.query('detail');
      if (detailParam && !VALID_DETAILS.has(detailParam as DetailLevel)) {
        return c.json(
          { error: 'invalid_value', message: `Invalid detail "${detailParam}"; expected overview, arrangement, or full.` },
          400,
        );
      }

      const barsParsed = parseBarsQuery(c.req.query('bars'));
      if (barsParsed === 'invalid') {
        return c.json(
          { error: 'invalid_value', message: `Invalid bars "${c.req.query('bars')}"; expected <a>..<b>.` },
          400,
        );
      }

      const laneParam = c.req.query('lane');
      const lanes = laneParam ? laneParam.split(',').map((s) => s.trim()).filter(Boolean) : undefined;

      const pageParam = c.req.query('page');
      const page = pageParam !== undefined ? Number(pageParam) : undefined;
      if (page !== undefined && (!Number.isInteger(page) || page < 1)) {
        return c.json({ error: 'invalid_value', message: `Invalid page "${pageParam}".` }, 400);
      }

      const maxLinesParam = c.req.query('max_lines');
      const maxLines = maxLinesParam !== undefined ? Number(maxLinesParam) : undefined;
      if (maxLines !== undefined && (!Number.isInteger(maxLines) || maxLines < 1)) {
        return c.json({ error: 'invalid_value', message: `Invalid max_lines "${maxLinesParam}".` }, 400);
      }

      const maxCharsParam = c.req.query('max_chars');
      const maxChars = maxCharsParam !== undefined ? Number(maxCharsParam) : undefined;
      if (maxChars !== undefined && (!Number.isInteger(maxChars) || maxChars < 1)) {
        return c.json({ error: 'invalid_value', message: `Invalid max_chars "${maxCharsParam}".` }, 400);
      }

      const noDegradeParam = c.req.query('no_degrade');
      const noDegrade = noDegradeParam === '1' || noDegradeParam === 'true';

      const opts: PrintOptions = {
        detail: (detailParam as DetailLevel | undefined) ?? 'arrangement',
        bars: barsParsed,
        lanes,
        pattern: c.req.query('pattern') || undefined,
        section: c.req.query('section') || undefined,
        show: c.req.query('show') || undefined,
        page,
        maxLines,
        maxChars,
        noDegrade,
        renderState: await readRenderState(ctx, slug, doc.revision),
      };

      const res = printArrangement(doc, { ...opts, asks: await ctx.store.getAsks(slug) });
      if (!res.ok) {
        return c.json(
          {
            error: res.rule,
            message: res.message,
            ...(res.suggestedFlags ? { suggestedFlags: res.suggestedFlags } : {}),
            ...(res.linesNeeded !== undefined ? { linesNeeded: res.linesNeeded } : {}),
            ...(res.charsNeeded !== undefined ? { charsNeeded: res.charsNeeded } : {}),
          },
          res.status as any,
        );
      }

      if (c.req.query('format') === 'json') {
        return c.json(res);
      }
      return c.text(res.text);
    });

    // POST /projects/:slug/text/arrangement/apply { text, dryRun?, expectedRevision?, allowOutside?, actor? }
    api.post('/projects/:slug/text/arrangement/apply', async (c) => {
      const slug = c.req.param('slug');
      let body: any;
      try {
        body = await c.req.json();
      } catch {
        return c.json(
          {
            error: 'invalid_value',
            refusals: [{ line: 1, col: 1, rule: 'invalid_value', message: 'Request body must be valid JSON.' }],
          },
          400,
        );
      }

      if (typeof body?.text !== 'string') {
        return c.json(
          {
            error: 'invalid_value',
            refusals: [{ line: 1, col: 1, rule: 'invalid_value', message: 'Field "text" (string) is required.' }],
          },
          400,
        );
      }

      const res = await applyArrangementText(ctx, slug, {
        text: body.text,
        dryRun: Boolean(body.dryRun),
        expectedRevision: typeof body.expectedRevision === 'number' ? body.expectedRevision : undefined,
        allowOutside: Boolean(body.allowOutside),
        actor: body.actor,
        note: typeof body.note === 'string' ? body.note : undefined,
      });

      if (!res.ok) {
        const formatted = res.refusals
          .map((r) => {
            const loc =
              r.line != null && r.col != null
                ? `line ${r.line}, col ${r.col}${r.id ? ` (${r.id})` : ''}`
                : r.id
                  ? `(${r.id})`
                  : 'apply';
            return `${loc}: ${r.rule} — ${r.message}`;
          })
          .join('\n');
        return c.json(
          {
            error: res.error,
            message: formatted,
            ...(res.currentRevision !== undefined ? { currentRevision: res.currentRevision } : {}),
            refusals: res.refusals,
          },
          res.status as any,
        );
      }
      return c.json(res, 200);
    });
  },
};

export default arrangeModule;
