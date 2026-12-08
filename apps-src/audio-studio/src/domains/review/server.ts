import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { DomainModule, ProjectDoc, RenderManifest, ServerContext } from '../../shared/contract';
import { formatAutoSummary } from '../arrange/core/units';
import { measureRenderWindow } from '../analysis/core/render-window-measurement';
import {
  readLatestManifest,
  readSavedSnapshot,
  revisionRenderDir,
} from '../render/core/contract-writer';
import { parseBarsRange } from '../render/core/schedule';
import { extractLaneLyricsPerBar } from '../synth/core/phonemes';
import {
  composeListen,
  formatListenText,
  type ListenDetail,
  type MeasuredListenStem,
} from './core/listen';

const VALID_DETAILS = new Set<ListenDetail>(['summary', 'standard']);
const SAFE_STEM_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

async function readManifestForRevision(
  renderRoot: string,
  slug: string,
  rev: number,
): Promise<RenderManifest | null> {
  const manifestPath = path.join(revisionRenderDir(renderRoot, slug, rev), 'render.json');
  try {
    const raw = await fs.readFile(manifestPath, 'utf8');
    return JSON.parse(raw) as RenderManifest;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw err;
  }
}


const reviewModule: DomainModule = {
  id: 'review' as DomainModule['id'],

  routes(api, ctx: ServerContext) {
    // GET /projects/:slug/listen?bars=&stem=&rev=&detail=&format=
    api.get('/projects/:slug/listen', async (c) => {
      const slug = c.req.param('slug');
      let liveDoc: ProjectDoc;
      try {
        liveDoc = await ctx.store.get(slug);
      } catch (err) {
        return c.json(
          { error: 'unknown_id', message: err instanceof Error ? err.message : `Project "${slug}" not found.` },
          404,
        );
      }

      const detailRaw = c.req.query('detail') ?? 'standard';
      if (!VALID_DETAILS.has(detailRaw as ListenDetail)) {
        return c.json(
          { error: 'invalid_value', message: `Invalid detail "${detailRaw}"; expected summary or standard.` },
          400,
        );
      }
      const detail = detailRaw as ListenDetail;

      const revRaw = c.req.query('rev');
      let manifest: RenderManifest | null;
      if (revRaw !== undefined && revRaw !== '') {
        if (!/^\d+$/.test(revRaw)) {
          return c.json({ error: 'invalid_value', message: 'rev must be a non-negative integer.' }, 400);
        }
        const revNum = Number(revRaw);
        manifest = await readManifestForRevision(ctx.config.renderRoot, slug, revNum);
        if (!manifest) {
          return c.json(
            { error: 'no_render', message: `No render found for project "${slug}" at revision ${revNum}; run "aus render" first.` },
            404,
          );
        }
      } else {
        manifest = await readLatestManifest(ctx.config.renderRoot, slug);
        if (!manifest) {
          return c.json(
            { error: 'no_render', message: `No render found for project "${slug}"; run "aus render" first.` },
            404,
          );
        }
      }

      const stemQuery = c.req.query('stem')?.trim();
      if (stemQuery) {
        if (
          stemQuery.includes('..') ||
          stemQuery.includes('/') ||
          stemQuery.includes('\\') ||
          !SAFE_STEM_NAME_RE.test(stemQuery)
        ) {
          return c.json({ error: 'invalid_value', message: `Invalid stem name "${stemQuery}".` }, 400);
        }
      }

      // Autosave renders skip stems; per-lane peak/RMS for the window needs them, so build them once here.
      if ((stemQuery || manifest.stems.length === 0) && ctx.services['render.ensureStems']) {
        try { manifest = await ctx.services['render.ensureStems'](slug, manifest.revision); }
        catch (error) {
          // A mix listen still answers without lanes (a pinned stemless render cannot gain stems).
          if (stemQuery) return c.json({ error: 'render_failed', message: error instanceof Error ? error.message : String(error) }, 500);
        }
      }
      const snapshot = (await readSavedSnapshot(ctx.store.dir(slug), manifest.revision)) ?? liveDoc;
      const sig = snapshot.tempo.sig;
      const bpm = snapshot.tempo.bpm || 120;
      const secPerBeat = (60 / bpm) * (4 / (sig[1] || 4));

      const barsRaw = c.req.query('bars')?.trim();
      const bpb = sig[0] || 4;
      let startBar = 1;
      let endBar = Math.max(1, snapshot.bars);
      let rangeSec: { startSec: number; endSec: number } | undefined;
      if (barsRaw) {
        try {
          const parsed = parseBarsRange(barsRaw, bpb);
          rangeSec = {
            startSec: parsed.fromBeat * secPerBeat,
            endSec: parsed.toBeat * secPerBeat,
          };
          startBar = Math.floor(parsed.fromBeat / bpb) + 1;
          endBar = Math.max(startBar, Math.ceil(parsed.toBeat / bpb));
        } catch (err) {
          return c.json(
            { error: 'invalid_value', message: err instanceof Error ? err.message : `Invalid bars "${barsRaw}".` },
            400,
          );
        }
      }

      const revDir = path.resolve(revisionRenderDir(ctx.config.renderRoot, slug, manifest.revision));
      const stemsDir = path.resolve(revDir, 'stems');

      const laneNameById = new Map(snapshot.lanes.map((l) => [l.id, l.name]));

      try {
        let targetLabel:string;
        let target:Awaited<ReturnType<typeof measureRenderWindow>>;
        const stems:MeasuredListenStem[]=[];
        const measure=(targetId:string,file:string | undefined,silent=false) => measureRenderWindow({
          ctx,project:slug,renderDir:revDir,manifest,target:targetId,file,silent,rangeSec,
        });

        if (stemQuery) {
          const entry=manifest.stems.find(s=>s.name===stemQuery || s.lane===stemQuery);
          if (!entry) return c.json({error:'unknown_id',message:`Stem "${stemQuery}" not found in revision ${manifest.revision} render.`},404);
          const stemFileName=`${(entry?.name ?? stemQuery).replace(/[^a-zA-Z0-9._-]/g,'_')}.wav`;
          const stemFull=path.resolve(stemsDir,stemFileName), rel=path.relative(stemsDir,stemFull);
          if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return c.json({error:'invalid_value',message:`Invalid stem "${stemQuery}".`},400);
          const laneId=entry?.lane ?? stemQuery;
          try { target=await measure(`stem:${laneId}`,stemFull,Boolean(entry.silent)); }
          catch(error) {
            if ((error as NodeJS.ErrnoException)?.code==='ENOENT') return c.json({error:'unknown_id',message:`Stem "${stemQuery}" not found in revision ${manifest.revision} render.`},404);
            throw error;
          }
          targetLabel=`stem:${entry?.name ?? stemQuery}:rev${manifest.revision}`;
          const lyrics=extractLaneLyricsPerBar(snapshot,laneId,startBar,endBar);
          stems.push({name:entry?.name ?? stemQuery,laneId,laneName:laneNameById.get(laneId),...target,...(lyrics.length ? {lyrics} : {})});
        } else {
          target=await measure('mix',path.join(revDir,'mix.wav'));
          targetLabel=`mix:rev${manifest.revision}`;
          for (const entry of manifest.stems) {
            if (entry.silent) continue;
            const safeName=entry.name.replace(/[^a-zA-Z0-9._-]/g,'_');
            try {
              const measured=await measure(`stem:${entry.lane}`,path.resolve(stemsDir,`${safeName}.wav`));
              const lyrics=extractLaneLyricsPerBar(snapshot,entry.lane,startBar,endBar);
              stems.push({name:entry.name,laneId:entry.lane,laneName:laneNameById.get(entry.lane),...measured,...(lyrics.length ? {lyrics} : {})});
            } catch(error) {
              if ((error as NodeJS.ErrnoException)?.code!=='ENOENT') throw error;
            }
          }
        }
        const musicalDurationSec=Math.max(1,snapshot.bars)*(sig[0]||4)*secPerBeat;
        const fullRenderDurSec=Number.isFinite(manifest.durationSec) && manifest.durationSec>0
          ? manifest.durationSec : target.measurement.frames/target.measurement.sampleRate;
        const rawTailSec=fullRenderDurSec-musicalDurationSec;
        const tailSec=rawTailSec>0.05 ? Math.round(rawTailSec*1000)/1000 : undefined;
        const autoCurves=(snapshot.automation ?? []).filter(a=>!stemQuery || a.target===stems[0]?.laneId);
        const autoSummaries=autoCurves.map(a=>formatAutoSummary(a,sig));
        const analysis=composeListen({
          project:slug,revision:manifest.revision,target:targetLabel,bars:barsRaw || undefined,rangeSec,tailSec,
          ...target,stems,...(autoSummaries.length ? {automation:autoSummaries} : {}),
        });
        const text = formatListenText(analysis, detail);
        if (c.req.query('format') === 'json') {
          return c.json({ ...analysis, text });
        }
        return c.text(text);
      } catch (err) {
        return c.json(
          { error: 'listen_failed', message: err instanceof Error ? err.message : String(err) },
          500,
        );
      }
    });
  },
};

export default reviewModule;
