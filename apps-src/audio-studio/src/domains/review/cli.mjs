import { listAudioStudioApps, runDomiosCli } from '../../cli/discover.mjs';

function strFlag(flags, key) {
  const v = flags?.[key];
  if (typeof v === 'string') return v;
  if (Array.isArray(v) && v.length > 0) return String(v[v.length - 1]);
  return undefined;
}

function boolFlag(flags, key) {
  const v = flags?.[key];
  if (v === true || v === 'true' || v === '1') return true;
  if (v === false || v === 'false' || v === '0') return false;
  return undefined;
}

function parseBarsArg(raw, sig = [4, 4]) {
  const m = /^(\d+)\.\.(\d+)$/.exec(String(raw ?? '').trim());
  if (!m) return null;
  const startBar = Number(m[1]);
  const endBar = Number(m[2]);
  if (!Number.isInteger(startBar) || !Number.isInteger(endBar) || startBar < 1 || endBar <= startBar) {
    return null;
  }
  const bpb = sig[0] > 0 ? sig[0] : 4;
  return {
    startBar,
    endBar,
    startBeat: (startBar - 1) * bpb,
    endBeat: (endBar - 1) * bpb,
  };
}

export default {
  nouns: {
    listen: {
      summary: 'Analyse a rendered mix or stem over an optional bar range (agent ears).',
      verbs: {
        default: {
          summary: 'Report per-lane LUFS/peak, octave-band balance, clipping, and masking hints as @aus-analysis 1 text.',
          usage: 'aus listen [--bars a..b] [--stem <name>] [--rev N] [--detail summary|standard] [--project <slug>] [--json]',
          examples: [
            'aus listen',
            'aus listen --bars 1..5 --detail standard',
            'aus listen --stem bass --rev 4 --json',
          ],
          async run(args, api) {
            const slug = api.requireProject();
            const params = new URLSearchParams();
            const bars = strFlag(args.flags, 'bars');
            const stem = strFlag(args.flags, 'stem');
            const rev = strFlag(args.flags, 'rev');
            const detail = strFlag(args.flags, 'detail');

            if (bars !== undefined) params.set('bars', bars);
            if (stem !== undefined) params.set('stem', stem);
            if (rev !== undefined) params.set('rev', rev);
            if (detail !== undefined) params.set('detail', detail);
            if (api.json) params.set('format', 'json');

            const qs = params.toString();
            const reqPath = `projects/${encodeURIComponent(slug)}/listen${qs ? `?${qs}` : ''}`;

            try {
              if (api.json) {
                const res = await api.get(reqPath);
                api.print(res, res.text ?? '');
              } else {
                const text = await api.getText(reqPath);
                api.print({ text }, text.trimEnd());
              }
            } catch (err) {
              const body = err?.body;
              const msg = body?.message ?? err?.message ?? 'Failed to analyse rendered audio.';
              api.fail(msg, err?.status === 400 ? 2 : 1);
            }
          },
        },
      },
    },

    cue: {
      summary: 'Suggest a bar range for the owner to listen to in the UI (never auto-plays).',
      verbs: {
        default: {
          summary: 'Post a cue chip to the running Audio Studio app via domios app post --handle cue.',
          usage: 'aus cue --bars a..b [--loop] [--note "<text>"] [--project <slug>] [--json]',
          examples: [
            'aus cue --bars 5..9 --loop --note "Check the chorus transition"',
            'aus cue --bars 1..5 --json',
          ],
          async run(args, api) {
            const barsRaw = strFlag(args.flags, 'bars') ?? args._[0];
            if (!barsRaw) {
              api.fail('Missing --bars a..b range; usage: aus cue --bars 5..9 [--loop] [--note "..."].', 2);
            }

            let sig = [4, 4];
            const slug =
              (typeof args.flags.project === 'string' && args.flags.project.trim()) ||
              api.project ||
              undefined;
            if (slug) {
              try {
                const doc = await api.get(`projects/${encodeURIComponent(slug)}`);
                if (Array.isArray(doc?.tempo?.sig) && doc.tempo.sig.length === 2) {
                  sig = doc.tempo.sig;
                }
              } catch {
                // Fall back to 4/4 if backend is offline or project lookup fails
              }
            }

            const parsed = parseBarsArg(barsRaw, sig);
            if (!parsed) {
              api.fail(`Invalid --bars "${barsRaw}"; expected <a>..<b> with 1 <= a < b (e.g. 5..9).`, 2);
            }

            const loop = Boolean(boolFlag(args.flags, 'loop'));
            const note = strFlag(args.flags, 'note')?.trim() || undefined;

            const apps = await listAudioStudioApps(api.env);
            const appEntry = apps[0];
            const appId = appEntry?.app_id || appEntry?.id;
            if (!appId) {
              api.fail(
                'No running Audio Studio app was found via "domios app list --json"; launch Audio Studio first.',
                3,
              );
            }

            const payload = {
              startBeat: parsed.startBeat,
              endBeat: parsed.endBeat,
              ...(loop ? { loop: true } : {}),
              ...(note ? { note } : {}),
              ...(slug ? { project: slug } : {}),
            };
            const payloadJson = JSON.stringify(payload);
            const postArgs = ['app', 'post', String(appId), '--handle', 'cue', payloadJson];

            let postStdout = '';
            try {
              const out = await runDomiosCli(postArgs, { env: api.env });
              postStdout = out.stdout?.trim() ?? '';
            } catch (err) {
              api.fail(`Failed to post cue to app ${appId}: ${err.message}`, 1);
            }

            const result = {
              ok: true,
              appId: String(appId),
              handle: 'cue',
              bars: `${parsed.startBar}..${parsed.endBar}`,
              payload,
              command: ['domios', ...postArgs],
              ...(postStdout ? { output: postStdout } : {}),
            };

            api.print(
              result,
              () =>
                `Cued bars ${parsed.startBar}..${parsed.endBar}${loop ? ' (loop)' : ''}${note ? ` — "${note}"` : ''} in Audio Studio (${appId}).`,
            );
          },
        },
      },
    },
  },
};
