import { formatActorName, formatRelativeTime } from '../shared/change-display.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { writeProjectContext } from './context.mjs';
import { listAudioStudioApps, runDomiosCli, probeHealth } from './discover.mjs';
import { legacyDataRoot } from './data-root.mjs';
import { migrationDryRun, migrateStorage } from './storage-migration.mjs';

async function assertNoLiveBackends(env, source) {
  // Unlike ordinary discovery, inability to query Domios is not treated as empty.
  const { stdout } = await runDomiosCli(['app', 'list', '--all', '--json'], { env });
  const parsed = JSON.parse(stdout);
  const active = parsed?.result?.active;
  if (!Array.isArray(active)) throw new Error('Cannot establish active Domios apps');
  if (active.some((app) => app.slug === 'audio-studio')) throw new Error('Audio Studio app is still running');
  let names;
  try { names = await fs.readdir(path.join(source, 'discovery')); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  for (const name of names.filter((name) => name.endsWith('.json'))) {
    const record = JSON.parse(await fs.readFile(path.join(source, 'discovery', name), 'utf8'));
    const url = new URL(record.url);
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.pathname !== '/' || url.search || url.hash || url.username || url.password) throw new Error(`Invalid discovery entry: ${name}`);
    if (await probeHealth(url.origin, 1000)) throw new Error(`Live backend answers discovery entry: ${name}`);
  }
}

async function readTextSource(fileArg, cwd = process.cwd()) {
  if (fileArg === '-') {
    const chunks = [];
    for await (const chunk of process.stdin) {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
    }
    return Buffer.concat(chunks).toString('utf8');
  }
  const abs = path.resolve(cwd, fileArg);
  return fs.readFile(abs, 'utf8');
}

export default {
  nouns: {
    storage: {
      summary: 'Inspect and prune workspace storage.',
      verbs: {
        'migration-dry-run': {
          summary: 'Inventory legacy storage and describe a migration without writing files.',
          usage: 'aus storage migration-dry-run --destination <app-data-dir> [--json]',
          examples: ['aus storage migration-dry-run --destination /path/to/app-data'],
          async run(args, api) {
            if (typeof args.flags.destination !== 'string') throw new Error('Provide --destination with the host app-data directory');
            const result = await migrationDryRun(legacyDataRoot(api.env), path.resolve(api.cwd, args.flags.destination));
            api.print(result, () => [`Source: ${result.source}`, `Destination: ${result.dataRoot}`, `Files: ${result.files}`, `Bytes: ${result.bytes}`, ...result.plan.map((step, index) => `${index + 1}. ${step}`)].join('\n'));
          },
        },
        'migrate': {
          summary: 'Copy and verify stopped legacy storage, then publish the data-root marker.',
          usage: 'aus storage migrate --destination <app-data-dir> [--json]',
          examples: ['aus storage migrate --destination /path/to/app-data'],
          async run(args, api) {
            if (typeof args.flags.destination !== 'string') throw new Error('Provide --destination with the host app-data directory');
            const source = legacyDataRoot(api.env);
            const result = await migrateStorage(source, path.resolve(api.cwd, args.flags.destination), { assertNoLiveBackends: () => assertNoLiveBackends(api.env, source) });
            api.print(result, () => `Migration ${result.alreadyMigrated ? 'already completed' : 'verified'}: ${result.dataRoot}`);
          },
        },
        default: {
          summary: 'Show per-project disk use in bytes.',
          usage: 'aus storage [--json]', examples: ['aus storage'],
          async run(_args, api) {
            const report = await api.get('storage');
            api.print(report, () => ['project  renders  stems  previews  lanes  analysis  media (bytes)', ...report.projects.map(p => `${p.slug}  ${p.renders}  ${p.stems}  ${p.previews}  ${p.lanes}  ${p.analysis}  ${p.media}`)].join('\n'));
          },
        },
        prune: {
          summary: 'Prune excess renders, previews, and orphans, or show candidates.',
          usage: 'aus storage prune [--dry-run] [--json]', examples: ['aus storage prune --dry-run'],
          async run(args, api) {
            const report = await api.post('storage/prune', { dryRun: Boolean(args.flags['dry-run']) });
            api.print(report, () => [`${report.dryRun ? 'Would prune' : 'Pruned'} renders: ` + report.projects.map(p => `${p.slug}: ${p.prunedRenderRevisions.join(', ') || 'none'}`).join('; '), `Previews: ${report.previews.length ? report.previews.join(', ') : 'none'}`, `Lanes: ${report.lanes.length ? report.lanes.join(', ') : 'none'}`, `Orphans: ${report.orphans.length ? report.orphans.join(', ') : 'none'}`].join('\n'));
          },
        },
      },
    },
    batch: {
      summary: 'Apply a script of editing commands as one atomic revision.',
      verbs: {
        default: {
          summary: 'Compile and apply editing commands from a file or stdin.',
          usage: 'aus batch <file|-> [--dry-run] [--project <slug>] [--json]',
          examples: ['aus batch edits.txt', 'aus batch - --dry-run'],
          details: ['Supports essence apply, pattern lyrics and instrument new/apply along with note, lane, clip, automation, mix and section edits. Instrument apply takes a file (not stdin) within a batch. $last refers to the latest created item.'],
          async run(args, api) {
            const { runBatch } = await import('./batch.mjs');
            await runBatch(args, api);
          },
        },
      },
    },
    status: {
      summary: 'Show active project status and summary counts.',
      verbs: {
        default: {
          summary: 'Print active project revision, tempo, bars, and item counts.',
          usage: 'aus status [--project <slug>] [--json]',
          examples: ['aus status', 'aus status --project demo --json'],
          async run(_args, api) {
            const slug = api.requireProject();
            const doc = await api.get(`projects/${encodeURIComponent(slug)}`);
            const counts = {
              samples: doc.samples.length,
              slices: doc.samples.reduce((n, s) => n + s.slices.length, 0),
              instruments: doc.instruments.length,
              patterns: doc.patterns.length,
              sections: doc.sections.length,
              lanes: doc.lanes.length,
              clips: doc.clips.length,
              asks: (await api.get(`projects/${encodeURIComponent(slug)}/asks`)).asks.length,
            };
            const data = {
              slug: doc.slug,
              title: doc.title,
              revision: doc.revision,
              sampleRate: doc.sampleRate,
              tempo: doc.tempo,
              bars: doc.bars,
              counts,
            };
            api.print(
              data,
              () =>
                `${doc.slug} "${doc.title}" rev ${doc.revision} | ${doc.tempo.bpm} bpm ${doc.tempo.sig[0]}/${doc.tempo.sig[1]} | ${doc.bars} bars | ${doc.sampleRate} Hz\n` +
                `samples=${counts.samples} slices=${counts.slices} instruments=${counts.instruments} patterns=${counts.patterns} lanes=${counts.lanes} clips=${counts.clips} asks=${counts.asks}`,
            );
          },
        },
      },
    },

    doctor: {
      summary: 'Verify backend health, config validity, optional tools, and active project.',
      verbs: {
        default: {
          summary: 'Run Audio Studio diagnostics.',
          usage: 'aus doctor [--project <slug>] [--json]',
          examples: ['aus doctor', 'aus doctor --json'],
          async run(_args, api) {
            const health = await api.get('health');
            const list = await api.get('projects');
            const projects = Array.isArray(list?.projects) ? list.projects : [];
            const activeExists = api.project ? projects.some((p) => p.slug === api.project) : false;

            const report = {
              ok: Boolean(health.ok && health.configValid),
              backend: {
                ok: Boolean(health.ok),
                url: api.baseUrl,
                source: api.discovery?.source ?? 'configured',
                version: health.version ?? null,
                domains: health.domains ?? [],
              },
              config: {
                valid: Boolean(health.configValid),
                error: health.configError ?? null,
                workspaceDir: health.workspaceDir ?? null,
              },
              tools: {
                ffmpeg: health.tools?.ffmpeg ?? { available: false, path: null },
                browser: health.tools?.browser ?? { available: false, path: null },
              },
              project: {
                active: api.project ?? null,
                exists: activeExists,
                count: projects.length,
              },
            };

            api.print(report, () => {
              const lines = [
                `Backend: ok (${report.backend.url}, v${report.backend.version}, via ${report.backend.source})`,
                `Config: ${report.config.valid ? 'valid' : `invalid (${report.config.error})`} (${report.config.workspaceDir})`,
                `ffmpeg (optional): ${report.tools.ffmpeg.available ? `available (${report.tools.ffmpeg.path})` : 'not found (WAV import still works)'}`,
                `Browser for snapshot (optional): ${report.tools.browser.available ? `available (${report.tools.browser.path})` : 'not found'}`,
                `Project: ${report.project.active ? `${report.project.active}${report.project.exists ? '' : ' (missing)'}` : `none selected (${report.project.count} available)`}`,
              ];
              return lines.join('\n');
            });
          },
        },
      },
    },

    log: {
      summary: 'Show recent project changelog entries.',
      verbs: {
        default: {
          summary: 'List recent applied ops entries for the active project.',
          usage: 'aus log [--limit <n>] [--project <slug>] [--json]',
          examples: ['aus log', 'aus log --limit 10 --json'],
          async run(args, api) {
            const slug = api.requireProject();
            const limit = args.flags.limit ? Number(args.flags.limit) : 20;
            if (!Number.isInteger(limit) || limit < 1) {
              api.fail('Flag --limit must be a positive integer.', 2);
            }
            const res = await api.get(`projects/${encodeURIComponent(slug)}/log?limit=${limit}`);
            const entries = res.entries ?? [];
            api.print(res, () => {
              if (entries.length === 0) return 'No changelog entries.';
              return entries
                .map((e) => `${formatActorName(e.actor)} · rev ${e.revision} · ${e.summary} · ${formatRelativeTime(e.at)}`)
                .join('\n');
            });
          },
        },
      },
    },

    undo: {
      summary: 'Undo a changelog entry by id (defaults to latest).',
      verbs: {
        default: {
          summary: 'Apply the inverse of a changelog entry as a new revision.',
          usage: 'aus undo [entryId] [--expect-rev <n>] [--project <slug>] [--json]',
          examples: ['aus undo', 'aus undo e3_a1b2c3 --json'],
          async run(args, api) {
            const slug = api.requireProject();
            let entryId = args._[0];
            if (!entryId) {
              const logRes = await api.get(`projects/${encodeURIComponent(slug)}/log?limit=1`);
              entryId = logRes.entries?.[0]?.entryId;
              if (!entryId) {
                api.fail(`Project "${slug}" has no changelog entries to undo.`, 1);
              }
            }

            let expectedRevision;
            if (args.flags['expect-rev'] !== undefined && args.flags['expect-rev'] !== true) {
              expectedRevision = Number(args.flags['expect-rev']);
              if (!Number.isInteger(expectedRevision) || expectedRevision < 0) {
                api.fail('Flag --expect-rev must be a non-negative integer.', 2);
              }
            } else {
              const doc = await api.get(`projects/${encodeURIComponent(slug)}`);
              expectedRevision = doc.revision;
            }

            const result = await api.post(
              `projects/${encodeURIComponent(slug)}/ops/${encodeURIComponent(entryId)}/undo`,
              { expectedRevision, actor: api.actor },
            );
            api.print(result, () => `Undid ${entryId} at rev ${result.revision} (${result.entryId}).`);
          },
        },
      },
    },

    ops: {
      summary: 'Apply raw typed operation batches.',
      verbs: {
        apply: {
          summary: 'Apply a JSON array of ops (or ops request envelope) from a file or stdin (-).',
          usage: 'aus ops apply <file|-> [--expect-rev <n>] [--dry-run] [--note "<summary>"] [--project <slug>] [--json]',
          examples: [
            'aus ops apply batch.json --dry-run',
            'aus ops apply batch.json --note "Dropped Drums by 3 dB in the chorus"',
            'echo \'[{"op":"project.set","bpm":128}]\' | aus ops apply - --json',
          ],
          details: [
            'Bulk musical edits are ordinary ops in the same atomic batch: note.clear {patternId}, note.replace {patternId, notes:[{pitch,startBeat,durBeats,velocity}]}, clip.rm {laneId,all:true} or {laneId,startBeat,endBeat}, and section.rm {all:true}.',
            'Example batch: [{"op":"note.clear","patternId":"pat1"},{"op":"clip.rm","laneId":"lane1","all":true},{"op":"section.rm","all":true}]',
          ],
          async run(args, api) {
            const fileArg = args._[0];
            if (!fileArg) {
              api.fail('Missing ops input path; pass a JSON file path or "-" for stdin.', 2);
            }
            let raw;
            try {
              raw = await readTextSource(fileArg, api.cwd);
            } catch (err) {
              api.fail(`Could not read ops input "${fileArg}": ${err.message}`, 2);
            }
            let parsed;
            try {
              parsed = JSON.parse(raw);
            } catch (err) {
              api.fail(`Invalid JSON in ops input: ${err.message}`, 2);
            }

            const opsList = Array.isArray(parsed)
              ? parsed
              : Array.isArray(parsed?.ops)
                ? parsed.ops
                : null;
            if (!opsList) {
              api.fail('Ops input must be a JSON array of ops or an object with an "ops" array.', 2);
            }

            const dryRun = Boolean(args.flags['dry-run'] || (!Array.isArray(parsed) && parsed?.dryRun));
            const note =
              typeof args.flags.note === 'string'
                ? args.flags.note
                : !Array.isArray(parsed) && typeof parsed?.note === 'string'
                  ? parsed.note
                  : undefined;
            const result = await api.ops(opsList, { dryRun, ...(note ? { note } : {}) });
            api.print(result, () =>
              result.dryRun
                ? `Dry-run at rev ${result.revision}: ${result.applied} op(s) (${result.summary}).`
                : `Applied ${result.applied} op(s) at rev ${result.revision} (${result.summary}).`,
            );
          },
        },
      },
    },

    project: {
      summary: 'Create, list, select, inspect, update, and remove projects.',
      verbs: {
        ls: {
          summary: 'List all projects in the workspace.',
          usage: 'aus project ls [--json]',
          examples: ['aus project ls', 'aus project ls --json'],
          async run(_args, api) {
            const res = await api.get('projects');
            const projects = res.projects ?? [];
            api.print(res, () => {
              if (projects.length === 0) return 'No projects found.';
              return projects
                .map((p) => {
                  const mark = p.slug === api.project ? '*' : ' ';
                  return `${mark} ${p.slug}  rev ${p.revision}  "${p.title}"`;
                })
                .join('\n');
            });
          },
        },

        new: {
          summary: 'Create a new project.',
          usage: 'aus project new <slug> [--title "<title>"] [--json]',
          examples: ['aus project new demo --title "Demo track"', 'aus project new sketch --json'],
          async run(args, api) {
            const slug = args._[0];
            if (!slug) {
              api.fail('Missing project slug; usage: aus project new <slug> [--title "..."].', 2);
            }
            const title = typeof args.flags.title === 'string' ? args.flags.title : undefined;
            const doc = await api.post('projects', { slug, ...(title ? { title } : {}) });
            api.print(doc, () => `Created project ${doc.slug} "${doc.title}" at rev ${doc.revision}.`);
          },
        },

        use: {
          summary: 'Set the active project in .aus-context.json in the current directory.',
          usage: 'aus project use <slug> [--json]',
          examples: ['aus project use demo'],
          async run(args, api) {
            const slug = args._[0];
            if (!slug) {
              api.fail('Missing project slug; usage: aus project use <slug>.', 2);
            }
            const filePath = await writeProjectContext(slug, api.cwd);
            api.print({ project: slug, contextFile: filePath }, () => `Active project set to ${slug}.`);
          },
        },

        show: {
          summary: 'Show the full project document.',
          usage: 'aus project show [slug] [--json]',
          examples: ['aus project show demo --json', 'aus project show'],
          async run(args, api) {
            const slug = args._[0] || api.requireProject();
            const doc = await api.get(`projects/${encodeURIComponent(slug)}`);
            api.print(
              doc,
              () =>
                `${doc.slug} "${doc.title}" rev ${doc.revision} | bpm ${doc.tempo.bpm} sig ${doc.tempo.sig[0]}/${doc.tempo.sig[1]} bars ${doc.bars} sr ${doc.sampleRate}`,
            );
          },
        },

        set: {
          summary: 'Update project title, tempo, time signature, or length in bars.',
          usage: 'aus project set [--title "<t>"] [--bpm <n>] [--sig <n/d>] [--bars <n>] [--expect-rev <n>] [--dry-run] [--json]',
          examples: ['aus project set --bpm 128 --bars 32', 'aus project set --sig 3/4 --title "Waltz" --json'],
          async run(args, api) {
            const op = { op: 'project.set' };
            if (typeof args.flags.title === 'string') op.title = args.flags.title;
            if (typeof args.flags.bpm === 'string') {
              const bpm = Number(args.flags.bpm);
              if (!Number.isFinite(bpm)) api.fail('Flag --bpm must be a number.', 2);
              op.bpm = bpm;
            }
            if (typeof args.flags.bars === 'string') {
              const bars = Number(args.flags.bars);
              if (!Number.isInteger(bars)) api.fail('Flag --bars must be an integer.', 2);
              op.bars = bars;
            }
            if (typeof args.flags.sig === 'string') {
              const m = /^(\d+)\/(\d+)$/.exec(args.flags.sig.trim());
              if (!m) api.fail('Flag --sig must look like 4/4 or 3/4.', 2);
              op.sig = [Number(m[1]), Number(m[2])];
            }
            if (Object.keys(op).length === 1) {
              api.fail('Specify at least one of --title, --bpm, --sig, or --bars.', 2);
            }
            const result = await api.ops([op]);
            api.print(result, () =>
              result.dryRun
                ? `Dry-run at rev ${result.revision}: ${result.summary}.`
                : `Updated project at rev ${result.revision} (${result.summary}).`,
            );
          },
        },

        rm: {
          summary: 'Delete a project and its directory.',
          usage: 'aus project rm <slug> [--json]',
          examples: ['aus project rm scratch'],
          async run(args, api) {
            const slug = args._[0];
            if (!slug) {
              api.fail('Missing project slug; usage: aus project rm <slug>.', 2);
            }
            const res = await api.del(`projects/${encodeURIComponent(slug)}`);
            api.print(res, () => `Deleted project ${slug}.`);
          },
        },
      },
    },

    open: {
      summary: 'Open a project (and optional target item) in the running Audio Studio app.',
      verbs: {
        default: {
          summary: 'Post open_project to the running Audio Studio Workspace App via domios app post.',
          usage: 'aus open --project <slug> [--target <id>] [--json]',
          examples: [
            'aus open --project demo',
            'aus open --project demo --target smp1 --json',
          ],
          async run(args, api) {
            const slug =
              (typeof args.flags.project === 'string' && args.flags.project.trim()) ||
              args._[0] ||
              api.project;
            if (!slug) {
              api.fail('Missing project slug; pass --project <slug>.', 2);
            }
            const target =
              typeof args.flags.target === 'string' && args.flags.target.trim()
                ? args.flags.target.trim()
                : undefined;

            const apps = await listAudioStudioApps(api.env);
            const appEntry = apps[0];
            const appId = appEntry?.app_id || appEntry?.id;
            if (!appId) {
              api.fail(
                'No running Audio Studio app was found via "domios app list --json"; launch Audio Studio first.',
                3,
              );
            }

            const payload = target ? { project: slug, target } : { project: slug };
            const payloadJson = JSON.stringify(payload);
            const postArgs = ['app', 'post', String(appId), '--handle', 'open_project', payloadJson];

            let postStdout = '';
            try {
              const out = await runDomiosCli(postArgs, { env: api.env });
              postStdout = out.stdout?.trim() ?? '';
            } catch (err) {
              api.fail(`Failed to post open_project to app ${appId}: ${err.message}`, 1);
            }

            const result = {
              ok: true,
              appId: String(appId),
              handle: 'open_project',
              payload,
              command: ['domios', ...postArgs],
              ...(postStdout ? { output: postStdout } : {}),
            };
            api.print(
              result,
              () =>
                `Opened project ${slug}${target ? ` at ${target}` : ''} in Audio Studio (${appId}).`,
            );
          },
        },
      },
    },

    snapshot: {
      summary: 'Capture a PNG screenshot of the Audio Studio UI.',
      verbs: {
        default: {
          summary: 'Render the Audio Studio UI in a headless Chromium browser and save PNG.',
          usage: 'aus snapshot --out <png> [--width <px>] [--height <px>] [--project <slug>] [--target <id>] [--theme light|dark|emerald] [--tab <panelId>] [--json]',
          examples: [
            'aus snapshot --out view.png',
            'aus snapshot --out view.png --width 1440 --height 900 --project demo --theme emerald --tab piano-roll --json',
          ],
          async run(args, api) {
            const outFlag = typeof args.flags.out === 'string' ? args.flags.out : args._[0];
            if (!outFlag) {
              api.fail('Missing output path; pass --out <file.png>.', 2);
            }
            const outPath = path.resolve(api.cwd, outFlag);
            const width = args.flags.width ? Number(args.flags.width) : undefined;
            const height = args.flags.height ? Number(args.flags.height) : undefined;
            if (width !== undefined && (!Number.isInteger(width) || width < 320)) {
              api.fail('Flag --width must be an integer >= 320.', 2);
            }
            if (height !== undefined && (!Number.isInteger(height) || height < 240)) {
              api.fail('Flag --height must be an integer >= 240.', 2);
            }

            let theme;
            if (args.flags.theme !== undefined) {
              const rawTheme = String(args.flags.theme).trim().toLowerCase();
              if (!['light', 'dark', 'emerald'].includes(rawTheme)) {
                api.fail('Flag --theme must be one of: light, dark, emerald.', 2);
              }
              theme = rawTheme;
            }
            const tab = typeof args.flags.tab === 'string' && args.flags.tab.trim() ? args.flags.tab.trim() : undefined;
            const target = typeof args.flags.target === 'string' ? args.flags.target : undefined;
            const res = await api.post('snapshot', {
              out: outPath,
              ...(width ? { width } : {}),
              ...(height ? { height } : {}),
              ...(api.project ? { project: api.project } : {}),
              ...(target ? { target } : {}),
              ...(theme ? { theme } : {}),
              ...(tab ? { tab } : {}),
            });
            api.print(res, () => `Saved UI snapshot ${res.width}x${res.height} to ${res.path} (sha256 ${res.sha256.slice(0, 12)}).`);
          },
        },
      },
    },
  },
};
