import path from 'node:path';
import { CliError, assertKnownFlags, parseNumberFlag, readContext, writeContext, apiFetch, buildActor, uploadLocalMediaFile, applyOpsWithConflictRules, readTextInputSyncOrFile } from './cli-support.mjs';

const MEDIA_IMPORT_CONCURRENCY = 4;

export async function runProjectCommand({ stdinText, env, flags, jsonMode, contextPath, baseUrl, cmd, sub, rest, slug, audioLinkProjects, printResult, printMutation, stdout, stderr }) {
    if (cmd === 'shot' && sub === 'set') {
      const clipId = typeof flags.clip === 'string' ? flags.clip : rest[0];
      if (!clipId) {
        throw new CliError('Usage: vs shot set --clip <id> --stage <name> --task <key> [--verdict ...] [--version ...].');
      }
      const project = await apiFetch(baseUrl, `/api/projects/${encodeURIComponent(slug)}`);
      const existingClip = project.timeline.clips.find((c) => c.id === clipId);
      if (!existingClip) {
        throw new CliError(`Clip '${clipId}' not found in project '${slug}'.`);
      }
      const nextCard = {
        ...(existingClip.shotCard || {}),
        ...(typeof flags.stage === 'string' ? { stage: flags.stage } : {}),
        ...(typeof flags.task === 'string' ? { task: flags.task } : {}),
        ...(typeof flags.verdict === 'string'
          ? { verdict: flags.verdict, criticVerdict: flags.verdict }
          : {}),
        ...(typeof flags.version === 'string' ? { version: flags.version } : {}),
        ...(typeof flags.idea === 'string' ? { idea: flags.idea } : {}),
        ...(typeof flags.notes === 'string' ? { notes: flags.notes } : {}),
        ...(typeof flags.owner === 'string' ? { ownerAgent: flags.owner } : {}),
      };
      const res = await applyOpsWithConflictRules({
        baseUrl,
        slug,
        ops: [{ op: 'set_shot_card', clipId, shotCard: nextCard }],
        flags,
        env,
      });
      printMutation(res, `Updated shot card on '${clipId}' (rev ${res.revision}).`);
      return 0;
    }

    // ------------------------------------------------------------------------
    // status
    // ------------------------------------------------------------------------
    if (cmd === 'status') {
      const [project, commentsRes, exportsRes] = await Promise.all([
        apiFetch(baseUrl, `/api/projects/${encodeURIComponent(slug)}`),
        apiFetch(baseUrl, `/api/projects/${encodeURIComponent(slug)}/comments?status=open`),
        apiFetch(baseUrl, `/api/projects/${encodeURIComponent(slug)}/exports`),
      ]);
      const runningGens = (project.timeline.clips || []).filter(
        (c) => c.generation && ['queued', 'running'].includes(c.generation.status),
      );
      const trackList = (project.timeline.tracks || []).map((t) => ({
        id: t.id,
        kind: t.kind,
        name: t.name,
        clips: (project.timeline.clips || []).filter((c) => c.trackId === t.id).length,
      }));
      const summary = {
        ok: true,
        projectSlug: slug,
        title: project.metadata.title,
        revision: project.metadata.revision,
        aspectRatio: project.metadata.canvas.aspectRatio,
        fps: project.metadata.fps,
        durationSec: project.metadata.durationSec,
        tracks: trackList.length,
        trackIds: trackList.map((t) => t.id),
        trackList,
        clips: project.timeline.clips.length,
        openComments: (commentsRes.comments || []).length,
        runningGenerations: runningGens.length,
        renders: (exportsRes.jobs || []).length,
        musicLock: project.musicLock ?? null,
      };
      const compactTracks = trackList.map((t) => `${t.id}(${t.kind}:${t.clips})`).join(', ');
      printResult(
        summary,
        [
          `${summary.projectSlug} (rev ${summary.revision}) — ${summary.title}`,
          `format: ${summary.aspectRatio} @ ${summary.fps}fps (${summary.durationSec}s)`,
          `tracks (${summary.tracks}): ${compactTracks || 'none'}`,
          `clips: ${summary.clips} | open comments: ${summary.openComments} | running gens: ${summary.runningGenerations} | renders: ${summary.renders}`,
          ...(summary.musicLock
            ? [`music.lock: ${summary.musicLock.track} (start=${summary.musicLock.startS}s, dropFrame=${summary.musicLock.dropFrame})`]
            : []),
        ].join('\n'),
      );
      return 0;
    }

    // ------------------------------------------------------------------------
    // timeline [show <id> | apply <file|->]
    // ------------------------------------------------------------------------
    if (cmd === 'timeline') {
      if (sub === 'show') {
        assertKnownFlags(flags, new Set(['fields']), 'timeline show');
        const elemId = rest[0];
        if (!elemId) {
          throw new CliError('Usage: vs timeline show <id> [--fields <csv>] [--json].');
        }
        const qs = new URLSearchParams({ json: '1' });
        if (typeof flags.fields === 'string' && flags.fields.trim()) {
          qs.set('fields', flags.fields.trim());
        }
        const res = await apiFetch(
          baseUrl,
          `/api/projects/${encodeURIComponent(slug)}/timeline-show/${encodeURIComponent(elemId)}?${qs.toString()}`,
        );
        printResult(res, res.text || '');
        return 0;
      }

      if (sub === 'apply') {
        assertKnownFlags(flags, new Set(['allow-outside', 'range']), 'timeline apply');
        const target = rest[0];
        if (!target) {
          throw new CliError('Usage: vs timeline apply <file|-> [--dry-run] [--expect-rev N] [--allow-outside].');
        }
        let tfText;
        try {
          tfText = readTextInputSyncOrFile(target, stdinText);
        } catch (err) {
          throw new CliError(`Failed to read TF file "${target}": ${err.message}`);
        }
        const payload = {
          tf: tfText,
          actor: buildActor(flags, env),
          ...(flags['dry-run'] ? { dryRun: true } : {}),
          ...(flags['allow-outside'] ? { allowOutside: true } : {}),
          ...(typeof flags.range === 'string' ? { range: flags.range } : {}),
          ...(flags['expect-rev'] !== undefined
            ? { expectRevision: parseNumberFlag(flags, 'expect-rev', { required: true }) }
            : {}),
        };

        const rawRes = await fetch(
          `${baseUrl}/api/projects/${encodeURIComponent(slug)}/timeline/apply`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
          },
        );
        const data = await rawRes.json().catch(() => ({
          ok: false,
          status: rawRes.status,
          code: 'error',
          message: `HTTP ${rawRes.status}`,
          refusals: [],
        }));

        if (!rawRes.ok || data.ok === false) {
          if (jsonMode) {
            stdout(JSON.stringify(data, null, 2) + '\n');
          } else {
            const refs = Array.isArray(data.refusals) && data.refusals.length > 0 ? data.refusals : [data];
            for (const r of refs) {
              const loc =
                r.line !== undefined
                  ? `line ${r.line}, col ${r.column ?? 1}${r.elementId ? ` (${r.elementId})` : ''}: `
                  : '';
              const ruleTag =
                r.code && r.rule && r.code !== r.rule
                  ? `${r.rule} (${r.code})`
                  : r.rule || r.code || 'refused';
              stderr(`${loc}${ruleTag} — ${r.message || 'Timeline apply refused.'}\n`);
            }
          }
          return 1;
        }

        if (jsonMode) {
          stdout(JSON.stringify(data, null, 2) + '\n');
        } else if (data.dryRun) {
          const opSummary =
            data.ops?.length > 0
              ? data.ops.map((o) => `  - ${o.op}${o.clipId ? ` (${o.clipId})` : ''}`).join('\n')
              : '  (0 ops — no-op)';
          stdout(`[DRY-RUN] ${data.ops?.length || 0} op(s) at rev ${data.revision}:\n${opSummary}\n`);
          if (data.beforeTf) {
            stdout(`--- before ---\n${data.beforeTf.endsWith('\n') ? data.beforeTf : `${data.beforeTf}\n`}`);
          }
          if (data.afterTf) {
            stdout(`--- after ---\n${data.afterTf.endsWith('\n') ? data.afterTf : `${data.afterTf}\n`}`);
          }
        } else if (data.noOp) {
          stdout(`No changes (0 ops, rev ${data.revision}).\n`);
        } else {
          stdout(`Applied ${data.ops?.length || 0} op(s) (rev ${data.revision}).\n`);
          if (data.afterTf) stdout(data.afterTf.endsWith('\n') ? data.afterTf : `${data.afterTf}\n`);
        }
        return 0;
      }

      if (sub && sub !== 'show' && sub !== 'apply') {
        throw new CliError(`Unknown timeline subcommand '${sub}'; valid subcommands: show, apply (or omit for reading).`);
      }

      assertKnownFlags(
        flags,
        new Set([
          'detail',
          'lane',
          'fields',
          'range',
          'around',
          'span',
          'page',
          'next',
          'prev',
          'max-lines',
          'max-chars',
          'expand',
        ]),
        'timeline',
      );

      const ctx = await readContext(contextPath);
      const qs = new URLSearchParams({ json: '1' });
      if (typeof flags.detail === 'string') qs.set('detail', flags.detail);
      if (typeof flags.lane === 'string') qs.set('lane', flags.lane);
      if (typeof flags.fields === 'string') qs.set('fields', flags.fields);
      if (typeof flags.range === 'string') qs.set('range', flags.range);
      if (typeof flags.around === 'string') qs.set('around', flags.around);
      if (flags.span !== undefined && flags.span !== true) qs.set('span', String(flags.span));
      if (flags['max-lines'] !== undefined) {
        qs.set('maxLines', String(parseNumberFlag(flags, 'max-lines', { required: true })));
      }
      if (flags['max-chars'] !== undefined) {
        qs.set('maxChars', String(parseNumberFlag(flags, 'max-chars', { required: true })));
      }
      if (flags.expand === true) {
        qs.set('expand', 'true');
      } else if (typeof flags.expand === 'string') {
        qs.set('expand', flags.expand);
      }

      let pageNum =
        flags.page !== undefined ? parseNumberFlag(flags, 'page', { required: true }) : null;
      if (flags.next) {
        pageNum = (pageNum ?? ctx.timelinePage ?? 1) + 1;
      } else if (flags.prev) {
        pageNum = Math.max(1, (pageNum ?? ctx.timelinePage ?? 2) - 1);
      }
      if (pageNum !== null) {
        qs.set('page', String(pageNum));
      }

      const res = await apiFetch(
        baseUrl,
        `/api/projects/${encodeURIComponent(slug)}/timeline-text?${qs.toString()}`,
      );
      if (res?.page !== undefined) {
        await writeContext(contextPath, {
          timelinePage: res.page,
          timelineTotalPages: res.totalPages ?? 1,
        }).catch(() => {});
      }
      printResult(res, res.text || '');
      return 0;
    }

    // ------------------------------------------------------------------------
    // tracks ls
    // ------------------------------------------------------------------------
    if (cmd === 'tracks') {
      if (sub === 'ls' || sub === 'list' || !sub) {
        const project = await apiFetch(baseUrl, `/api/projects/${encodeURIComponent(slug)}`);
        const tracks = [...(project.timeline.tracks || [])]
          .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
          .map((t) => ({
            id: t.id,
            name: t.name,
            kind: t.kind,
            order: t.order,
            clipCount: (project.timeline.clips || []).filter((c) => c.trackId === t.id).length,
          }));
        const lines = tracks.map(
          (t) => `${t.id}  [${t.kind}]  "${t.name}"  clips=${t.clipCount}`,
        );
        printResult(
          { ok: true, projectSlug: slug, revision: project.metadata.revision, tracks },
          lines.join('\n') || 'No tracks.',
        );
        return 0;
      }
      throw new CliError(`Unknown tracks subcommand '${sub}'; valid subcommands: ls.`);
    }

    // ------------------------------------------------------------------------
    // media import <filePath> [--kind video|image|audio|reference] [--name <n>]
    // ------------------------------------------------------------------------
    if (cmd === 'media') {
      if (sub === 'import') {
        const filePath = rest[0] || (typeof flags.file === 'string' ? flags.file : null);
        if (!filePath) {
          throw new CliError('Usage: vs media import <filePath> [--kind video|image|audio|reference] [--name <n>].');
        }
        const kind = typeof flags.kind === 'string' ? flags.kind : undefined;
        const actor = buildActor(flags, env);
        if (rest.length > 1) {
          if (typeof flags.name === 'string') {
            throw new CliError('Flag --name applies to a single file; omit it when importing several files.');
          }
          const results = new Array(rest.length);
          let next = 0;
          const lane = async () => {
            while (next < rest.length) {
              const index = next;
              next += 1;
              try {
                const res = await uploadLocalMediaFile({ baseUrl, slug, filePath: rest[index], kind, actor });
                results[index] = { path: rest[index], ok: true, duplicate: Boolean(res.duplicate), asset: res.asset };
              } catch (err) {
                results[index] = { path: rest[index], ok: false, error: err?.message || String(err) };
              }
            }
          };
          await Promise.all(Array.from({ length: Math.min(MEDIA_IMPORT_CONCURRENCY, rest.length) }, lane));
          const failed = results.filter((r) => !r.ok);
          printResult(
            { ok: failed.length === 0, imported: results.filter((r) => r.ok).length, failed: failed.length, results },
            results
              .map((r) => (r.ok ? `${r.duplicate ? 'Already in Library' : 'Imported'} '${r.asset.name}' -> mediaId=${r.asset.id}` : `FAILED ${r.path}: ${r.error}`))
              .join('\n'),
          );
          return failed.length === 0 ? 0 : 1;
        }
        let name = typeof flags.name === 'string' ? flags.name : undefined;
        if (name && !path.extname(name)) {
          const srcExt = path.extname(filePath);
          if (srcExt) name = `${name}${srcExt}`;
        }
        const res = await uploadLocalMediaFile({ baseUrl, slug, filePath, kind, name, actor });
        const asset = res.asset;
        printResult(
          {
            ok: true,
            duplicate: Boolean(res.duplicate),
            ...(res.message ? { message: res.message } : {}),
            ...(res.existingAsset ? { existingAsset: res.existingAsset } : {}),
            mediaId: asset.id,
            relPath: asset.relPath,
            kind: asset.kind,
            sha256: asset.sha256,
            asset,
          },
          res.duplicate
            ? `${res.message || 'Already in Library'}: '${asset.name}' (mediaId=${asset.id})`
            : `Imported '${asset.name}' -> mediaId=${asset.id} relPath=${asset.relPath}`,
        );
        return 0;
      }
      throw new CliError(`Unknown media subcommand '${sub}'; valid subcommands: import.`);
    }

    // ------------------------------------------------------------------------
    // library ls [--kind <k>] [--destination <name>] [--q <query>]
    // ------------------------------------------------------------------------
    if (cmd === 'library') {
      if (sub === 'ls' || sub === 'list' || !sub) {
        const qs = new URLSearchParams();
        if (typeof flags.kind === 'string') qs.set('kind', flags.kind);
        if (typeof flags.destination === 'string') qs.set('destination', flags.destination);
        if (typeof flags.q === 'string') qs.set('q', flags.q);
        const suffix = qs.toString() ? `?${qs.toString()}` : '';
        const res = await apiFetch(baseUrl, `/api/projects/${encodeURIComponent(slug)}/library${suffix}`);
        const items = res.items || [];
        const lines = items.map(
          (item) =>
            `${item.id}  [${item.kind}${item.destinationName ? ` · ${item.destinationName}` : ''}]  "${item.name}"  ${item.relPath}`,
        );
        printResult(res, lines.join('\n') || 'Library is empty.');
        return 0;
      }
      throw new CliError(`Unknown library subcommand '${sub}'; valid subcommands: ls.`);
    }

    // ------------------------------------------------------------------------
    // audio duck|link|relink|follow
    // ------------------------------------------------------------------------
    if (cmd === 'audio') {
      if (sub === 'duck') {
        const clipId = rest[0] || (typeof flags.clip === 'string' ? flags.clip : null);
        if (!clipId) {
          throw new CliError('Usage: vs audio duck <musicClipId> [--against <trackId>] [--db -12] [--off].');
        }
        const targetDb = parseNumberFlag(flags, 'db', { defaultValue: -12 });
        const op = {
          op: 'set_duck',
          clipId,
          enabled: !flags.off,
          targetDb,
          ...(typeof flags.against === 'string' ? { triggerTrackId: flags.against } : {}),
        };
        const res = await applyOpsWithConflictRules({ baseUrl, slug, ops: [op], flags, env });
        const duckedClip = res.project?.timeline?.clips?.find((c) => c.id === clipId);
        const kfCount = (duckedClip?.keyframes || []).filter((k) => k.property === 'volume').length;
        printMutation(
          res,
          `${op.enabled ? `Ducked '${clipId}' to ${targetDb} dB (${kfCount} volume keyframe(s))` : `Disabled ducking on '${clipId}'`} (rev ${res.revision}).`,
        );
        return 0;
      }

      if (sub === 'link') {
        assertKnownFlags(
          flags,
          new Set(['app', 'audio-project', 'stem', 'target', 'pinned', 'follow', 'library', 'start', 'title', 'track', 'clip']),
          'audio link',
        );
        const appSlug = typeof flags.app === 'string' ? flags.app.trim() : '';
        const audioProjectId = audioLinkProjects?.audioProject || '';
        if (!appSlug || !audioProjectId) {
          throw new CliError(
            'Usage: vs audio link --app <slug> --project <id> [--stem <name>] [--pinned] [--library <id>] [--start <s>].',
          );
        }
        const target =
          typeof flags.stem === 'string' && flags.stem.trim()
            ? `stem:${flags.stem.trim()}`
            : typeof flags.target === 'string' && flags.target.trim()
              ? flags.target.trim()
              : 'mix';
        let follow = 'latest';
        if (flags.pinned) {
          follow = 'pinned';
        } else if (typeof flags.follow === 'string') {
          const f = flags.follow.trim().toLowerCase();
          if (f !== 'latest' && f !== 'pinned') {
            throw new CliError(`Invalid --follow value '${flags.follow}'; expected 'latest' or 'pinned'.`);
          }
          follow = f;
        }
        const op = {
          op: 'link_audio',
          app: appSlug,
          project: audioProjectId,
          target,
          follow,
          ...(typeof flags.library === 'string' && flags.library.trim()
            ? { libraryRootId: flags.library.trim() }
            : {}),
          ...(flags.start !== undefined ? { startSec: parseNumberFlag(flags, 'start') } : {}),
          ...(typeof flags.title === 'string' && flags.title.trim() ? { title: flags.title.trim() } : {}),
          ...(typeof flags.track === 'string' && flags.track.trim() ? { trackId: flags.track.trim() } : {}),
          ...(typeof flags.clip === 'string' && flags.clip.trim() ? { clipId: flags.clip.trim() } : {}),
        };
        const res = await applyOpsWithConflictRules({ baseUrl, slug, ops: [op], flags, env });
        const linkedClipId =
          res.diff?.addedClipIds?.[0] || res.diff?.updatedClipIds?.[0] || op.clipId || null;
        const linkedClip = linkedClipId
          ? res.project?.timeline?.clips?.find((c) => c.id === linkedClipId)
          : null;
        const revNum = linkedClip?.appLink?.revision ?? '?';
        printMutation(
          res,
          `Linked audio '${linkedClip?.name || audioProjectId}' (${linkedClipId || 'clip'}, ${target}, rev ${revNum}, follow=${follow}) (rev ${res.revision}).`,
        );
        return 0;
      }

      if (sub === 'relink') {
        assertKnownFlags(flags, new Set(['clip']), 'audio relink');
        const clipId = rest[0] || (typeof flags.clip === 'string' ? flags.clip : undefined);
        if (flags['dry-run']) {
          const op = { op: 'relink_audio', ...(clipId ? { clipId } : {}) };
          const res = await applyOpsWithConflictRules({ baseUrl, slug, ops: [op], flags, env });
          printMutation(res, `Simulated audio relink${clipId ? ` for '${clipId}'` : ''}.`);
          return 0;
        }
        const actor = buildActor(flags, env);
        const headers = {
          ...(actor?.kind ? { 'x-actor-kind': actor.kind } : {}),
          ...(actor?.name ? { 'x-actor-name': actor.name } : {}),
          ...(actor?.tab ? { 'x-actor-tab': actor.tab } : {}),
          ...(actor?.task ? { 'x-actor-task': actor.task } : {}),
        };
        const res = await apiFetch(
          baseUrl,
          `/api/projects/${encodeURIComponent(slug)}/audio/relink`,
          {
            method: 'POST',
            headers,
            json: clipId ? { clipId } : {},
          },
        );
        const updatedList = Array.isArray(res.updated) ? res.updated : [];
        const flaggedList = Array.isArray(res.flagged) ? res.flagged : [];
        let summaryLine;
        if (updatedList.length > 0) {
          summaryLine = `${updatedList.map((u) => `${u.title} audio updated to rev ${u.revision}`).join('; ')}${res.musicLockChanged ? ' [Music lock: Changed]' : ''} (rev ${res.revision}).`;
        } else if (flaggedList.length > 0) {
          summaryLine = `Pinned audio has newer revision available: ${flaggedList.map((f) => `'${f.title}' (pinned rev ${f.revision}, latest rev ${f.latestRevision})`).join('; ')}.`;
        } else {
          summaryLine = `All linked audio clips are up to date (rev ${res.revision}).`;
        }
        const outJson = flags.full
          ? res
          : {
              ok: res.ok ?? true,
              revision: res.revision,
              updated: updatedList,
              flagged: flaggedList,
              musicLockChanged: Boolean(res.musicLockChanged),
              ...(res.entry ? { entry: res.entry } : {}),
            };
        printResult(outJson, summaryLine);
        return 0;
      }

      if (sub === 'follow') {
        assertKnownFlags(flags, new Set(['clip', 'follow']), 'audio follow');
        const clipId = rest[0] || (typeof flags.clip === 'string' ? flags.clip : null);
        const rawMode = rest[1] || (typeof flags.follow === 'string' ? flags.follow : '');
        const mode = String(rawMode || '').trim().toLowerCase();
        if (!clipId || (mode !== 'latest' && mode !== 'pinned')) {
          throw new CliError('Usage: vs audio follow <clipId> latest|pinned.');
        }
        const res = await applyOpsWithConflictRules({
          baseUrl,
          slug,
          ops: [{ op: 'set_audio_follow', clipId, follow: mode }],
          flags,
          env,
        });
        printMutation(res, `Set audio clip '${clipId}' follow mode to '${mode}' (rev ${res.revision}).`);
        return 0;
      }

      throw new CliError(`Unknown audio subcommand '${sub}'; valid subcommands: duck, link, relink, follow.`);
    }

    // ------------------------------------------------------------------------
    // clips list & clip show|add|move|trim|split|rm
    // ------------------------------------------------------------------------
}
