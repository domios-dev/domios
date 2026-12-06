import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { CliError, assertKnownFlags, parseNumberFlag, buildRenderProgressEmbedTag, apiFetch, buildActor, waitForExportJob } from './cli-support.mjs';

export async function runInspectCommand({ env, flags, jsonMode, workspaceDir, baseUrl, cmd, sub, rest, slug, printResult, printMutation, stdout, PRESET_ALIASES, ALL_SOCIAL_PRESETS }) {
    if (cmd === 'camera' && sub === 'export') {
      const sceneId = typeof flags.scene === 'string' ? flags.scene : rest[0];
      if (!sceneId) throw new CliError('Usage: vs camera export --scene <id> --in <t> --out <t> --fps <n>.');
      const payload = {
        tIn: parseNumberFlag(flags, 'in', { defaultValue: 0 }),
        tOut: parseNumberFlag(flags, 'out', { defaultValue: 1 }),
        fps: parseNumberFlag(flags, 'fps', { defaultValue: 24 }),
        depth: Boolean(flags.depth),
        normals: Boolean(flags.normals),
      };
      const res = await apiFetch(
        baseUrl,
        `/api/projects/${encodeURIComponent(slug)}/scenes/${encodeURIComponent(sceneId)}/export-camera`,
        { method: 'POST', json: payload },
      );
      printResult(res, `Exported ${res.camera.frameCount} camera frames -> ${res.path}`);
      return 0;
    }

    // ------------------------------------------------------------------------
    // comments ls | add | reply | resolve
    // ------------------------------------------------------------------------
    if (cmd === 'comments') {
      if (sub === 'ls' || sub === 'list' || !sub) {
        const st = typeof flags.status === 'string' ? flags.status : 'all';
        const res = await apiFetch(
          baseUrl,
          `/api/projects/${encodeURIComponent(slug)}/comments?status=${encodeURIComponent(st)}`,
        );
        const lines = (res.comments || []).map(
          (c) => `${c.id}  [${c.status}]  t=${c.timeSec.toFixed(2)}s  "${c.text}"`,
        );
        printResult(res, lines.join('\n') || 'No comments.');
        return 0;
      }
      if (sub === 'add') {
        const text = typeof flags.text === 'string' ? flags.text : rest.join(' ').trim();
        if (!text) {
          throw new CliError('Usage: vs comments add --text <t> [--clip <id>] [--t <sec>] [--in <s> --out <e>] [--track <id>].');
        }
        const inSec = flags.in !== undefined ? parseNumberFlag(flags, 'in') : undefined;
        const outSec = flags.out !== undefined ? parseNumberFlag(flags, 'out') : undefined;
        const tSec = flags.t !== undefined ? parseNumberFlag(flags, 't') : (inSec ?? 0);
        const payload = {
          text,
          timeSec: tSec,
          ...(outSec !== undefined ? { endSec: outSec } : {}),
          ...(typeof flags.clip === 'string' ? { clipId: flags.clip } : {}),
          ...(typeof flags.track === 'string' ? { trackId: flags.track } : {}),
          ...(typeof flags.aspect === 'string' ? { aspectRatio: flags.aspect } : {}),
          author: buildActor(flags, env),
        };
        const res = await apiFetch(
          baseUrl,
          `/api/projects/${encodeURIComponent(slug)}/comments`,
          { method: 'POST', json: payload },
        );
        printResult(res, `Added comment '${res.comment.id}' at t=${res.comment.timeSec.toFixed(2)}s (rev ${res.revision}).`);
        return 0;
      }
      if (sub === 'reply') {
        const id = rest[0];
        const text = typeof flags.text === 'string' ? flags.text : rest.slice(1).join(' ');
        if (!id || !text) throw new CliError('Usage: vs comments reply <id> --text "..." [--status working|replied].');
        const status = flags.status === 'working' ? 'working' : 'replied';
        const res = await apiFetch(
          baseUrl,
          `/api/projects/${encodeURIComponent(slug)}/comments/${encodeURIComponent(id)}/reply`,
          { method: 'POST', json: { text, status, author: buildActor(flags, env) } },
        );
        printResult(res, `Replied to comment '${id}' (${status}).`);
        return 0;
      }
      if (sub === 'resolve') {
        const id = rest[0];
        if (!id) throw new CliError('Usage: vs comments resolve <id> [--text "..."] [--rev N].');
        const payload = {
          ...(typeof flags.text === 'string' ? { text: flags.text } : {}),
          ...(flags.rev !== undefined ? { revision: parseNumberFlag(flags, 'rev') } : {}),
          author: buildActor(flags, env),
        };
        const res = await apiFetch(
          baseUrl,
          `/api/projects/${encodeURIComponent(slug)}/comments/${encodeURIComponent(id)}/resolve`,
          { method: 'POST', json: payload },
        );
        printResult(res, `Resolved comment '${id}' (rev ${res.revision}).`);
        return 0;
      }
      throw new CliError(`Unknown comments subcommand '${sub}'; valid subcommands: ls, add, reply, resolve.`);
    }

    // ------------------------------------------------------------------------
    // lint
    // ------------------------------------------------------------------------
    if (cmd === 'lint') {
      const report = await apiFetch(baseUrl, `/api/projects/${encodeURIComponent(slug)}/lint`);
      const lines = [
        `lint ${slug} (rev ${report.revision}): ${report.ok ? 'PASS' : 'FAIL'} (errors=${report.errorCount}, warnings=${report.warningCount})`,
        ...report.issues.map((i) => `  [${i.severity.toUpperCase()}] ${i.code}: ${i.message}`),
      ];
      printResult(report, lines.join('\n'));
      return 0;
    }

    // ------------------------------------------------------------------------
    // diff --since <rev>
    // ------------------------------------------------------------------------
    if (cmd === 'diff') {
      assertKnownFlags(flags, new Set(['since']), 'diff');
      const since = parseNumberFlag(flags, 'since', { defaultValue: 0 });
      const res = await apiFetch(
        baseUrl,
        `/api/projects/${encodeURIComponent(slug)}/diff?since=${encodeURIComponent(String(since))}`,
      );
      const lines = (res.changes || []).map((ch) => `r${ch.revision}  ${ch.summary}`);
      printResult(res, lines.join('\n') || `No changes since revision ${since}.`);
      return 0;
    }

    // ------------------------------------------------------------------------
    // contact-sheet [--per act|lane] [--out <file.png>]
    // ------------------------------------------------------------------------
    if (cmd === 'contact-sheet') {
      assertKnownFlags(flags, new Set(['per', 'out', 'width']), 'contact-sheet');
      const per = typeof flags.per === 'string' ? flags.per : undefined;
      if (per && per !== 'act' && per !== 'lane') {
        throw new CliError("Flag --per for contact-sheet must be 'act' or 'lane'.");
      }
      const res = await apiFetch(
        baseUrl,
        `/api/projects/${encodeURIComponent(slug)}/contact-sheet`,
        {
          method: 'POST',
          json: {
            ...(per ? { per } : {}),
            ...(flags.width !== undefined ? { width: parseNumberFlag(flags, 'width') } : {}),
          },
        },
      );
      let finalOutPath = res.absPath;
      if (typeof flags.out === 'string' && flags.out.trim()) {
        const destAbs = path.resolve(flags.out);
        await fsp.mkdir(path.dirname(destAbs), { recursive: true });
        if (res.absPath && fs.existsSync(res.absPath)) {
          await fsp.copyFile(res.absPath, destAbs);
        } else {
          const dl = await apiFetch(
            baseUrl,
            `/api/projects/${encodeURIComponent(slug)}/thumbs/${encodeURIComponent(res.filename)}`,
            { rawResponse: true },
          );
          await fsp.writeFile(destAbs, Buffer.from(await dl.arrayBuffer()));
        }
        finalOutPath = destAbs;
      }
      printResult(
        { ...res, outPath: finalOutPath },
        `Saved contact sheet (${res.width}x${res.height}, ${res.tileCount} tile(s), per=${res.per}) -> ${finalOutPath}`,
      );
      return 0;
    }

    // ------------------------------------------------------------------------
    // filmstrip --range a-b --every <s> [--out <file.png>]
    // ------------------------------------------------------------------------
    if (cmd === 'filmstrip') {
      assertKnownFlags(flags, new Set(['range', 'start', 'end', 'every', 'out']), 'filmstrip');
      const range = typeof flags.range === 'string' ? flags.range : undefined;
      const startSec = flags.start !== undefined ? parseNumberFlag(flags, 'start') : undefined;
      const endSec = flags.end !== undefined ? parseNumberFlag(flags, 'end') : undefined;
      const every = parseNumberFlag(flags, 'every', { defaultValue: 0.5 });
      if (!range && startSec === undefined && endSec === undefined) {
        throw new CliError('Usage: vs filmstrip --range <a-b> [--every <s>] [--out <file.png>].');
      }
      const res = await apiFetch(
        baseUrl,
        `/api/projects/${encodeURIComponent(slug)}/filmstrip`,
        {
          method: 'POST',
          json: {
            ...(range ? { range } : {}),
            ...(startSec !== undefined ? { startSec } : {}),
            ...(endSec !== undefined ? { endSec } : {}),
            every,
          },
        },
      );
      let finalOutPath = res.absPath;
      if (typeof flags.out === 'string' && flags.out.trim()) {
        const destAbs = path.resolve(flags.out);
        await fsp.mkdir(path.dirname(destAbs), { recursive: true });
        if (res.absPath && fs.existsSync(res.absPath)) {
          await fsp.copyFile(res.absPath, destAbs);
        } else {
          const dl = await apiFetch(
            baseUrl,
            `/api/projects/${encodeURIComponent(slug)}/thumbs/${encodeURIComponent(res.filename)}`,
            { rawResponse: true },
          );
          await fsp.writeFile(destAbs, Buffer.from(await dl.arrayBuffer()));
        }
        finalOutPath = destAbs;
      }
      printResult(
        { ...res, outPath: finalOutPath },
        `Saved filmstrip (${res.frameCount} frame(s), ${res.width}x${res.height}) -> ${finalOutPath}`,
      );
      return 0;
    }

    // ------------------------------------------------------------------------
    // snapshot [--width 1440] [--height 900] [--theme dark|light|emerald] [--out <file.png>]
    // ------------------------------------------------------------------------
    if (cmd === 'snapshot') {
      assertKnownFlags(flags, new Set(['width', 'height', 'theme', 'out', 'url']), 'snapshot');
      const width = parseNumberFlag(flags, 'width', { defaultValue: 1440 });
      const height = parseNumberFlag(flags, 'height', { defaultValue: 900 });
      const theme = typeof flags.theme === 'string' ? flags.theme : 'dark';
      if (!['dark', 'light', 'emerald'].includes(theme)) {
        throw new CliError("Flag --theme for snapshot must be 'dark', 'light', or 'emerald'.");
      }
      const res = await apiFetch(
        baseUrl,
        `/api/projects/${encodeURIComponent(slug)}/snapshot`,
        {
          method: 'POST',
          json: {
            width,
            height,
            theme,
            ...(typeof flags.url === 'string' ? { url: flags.url } : {}),
          },
        },
      );
      let finalOutPath = res.absPath;
      if (typeof flags.out === 'string' && flags.out.trim()) {
        const destAbs = path.resolve(flags.out);
        await fsp.mkdir(path.dirname(destAbs), { recursive: true });
        if (res.absPath && fs.existsSync(res.absPath)) {
          await fsp.copyFile(res.absPath, destAbs);
        } else {
          const dl = await apiFetch(
            baseUrl,
            `/api/projects/${encodeURIComponent(slug)}/thumbs/${encodeURIComponent(res.filename)}`,
            { rawResponse: true },
          );
          await fsp.writeFile(destAbs, Buffer.from(await dl.arrayBuffer()));
        }
        finalOutPath = destAbs;
      }
      printResult(
        { ...res, outPath: finalOutPath },
        `Saved snapshot (${res.width}x${res.height}, theme=${res.theme}) -> ${finalOutPath}`,
      );
      return 0;
    }

    // ------------------------------------------------------------------------
    // frame --t 8 --aspect 9:16 --out f.png
    // ------------------------------------------------------------------------
    if (cmd === 'frame') {
      const t = parseNumberFlag(flags, 't', { defaultValue: 0 });
      const qs = new URLSearchParams({ t: String(t) });
      if (typeof flags.aspect === 'string') qs.set('aspect', flags.aspect);
      if (typeof flags.theme === 'string') qs.set('theme', flags.theme);
      const res = await apiFetch(
        baseUrl,
        `/api/projects/${encodeURIComponent(slug)}/frame?${qs.toString()}`,
        { rawResponse: true },
      );
      const pngBytes = Buffer.from(await res.arrayBuffer());
      const outPath = typeof flags.out === 'string'
        ? path.resolve(flags.out)
        : path.resolve(workspaceDir, `frame-${slug}-${t}s.png`);
      await fsp.mkdir(path.dirname(outPath), { recursive: true });
      await fsp.writeFile(outPath, pngBytes);
      printResult(
        { ok: true, outPath, sizeBytes: pngBytes.byteLength, t, aspect: flags.aspect || null },
        `Saved frame (${pngBytes.byteLength} bytes) -> ${outPath}`,
      );
      return 0;
    }

    // ------------------------------------------------------------------------
    // render preview | export --preset ... [--all]
    // ------------------------------------------------------------------------
    if (cmd === 'render') {
      if (sub === 'preview') {
        const startRes = await apiFetch(
          baseUrl,
          `/api/projects/${encodeURIComponent(slug)}/render/preview`,
          {
            method: 'POST',
            json: {
              ...(flags.start !== undefined ? { startSec: parseNumberFlag(flags, 'start') } : {}),
              ...(flags.end !== undefined ? { endSec: parseNumberFlag(flags, 'end') } : {}),
              ...(flags.fps !== undefined ? { fps: parseNumberFlag(flags, 'fps') } : {}),
              ...(flags.width !== undefined ? { width: Math.round(parseNumberFlag(flags, 'width')) } : {}),
              ...(flags.height !== undefined ? { height: Math.round(parseNumberFlag(flags, 'height')) } : {}),
            },
          },
        );
        const embed = buildRenderProgressEmbedTag(slug, startRes.jobId);
        if (flags['no-wait']) {
          printResult(
            { ok: true, jobId: startRes.jobId, status: startRes.status || 'queued', embed },
            `Started 540p preview (${startRes.jobId})\nembed: ${embed}`,
          );
          return 0;
        }
        if (!jsonMode) {
          stdout(`embed: ${embed}\n`);
        }
        const completed = await waitForExportJob(baseUrl, startRes.jobId, {
          emitProgress: (line) => stdout(`${line}\n`),
          jsonMode,
        });
        const artifactPaths = (completed.outputs || []).map((o) =>
          path.resolve(workspaceDir, 'projects', slug, o.relPath),
        );
        const wsRelPaths = (completed.outputs || []).map((o) => `projects/${slug}/${o.relPath}`);
        printResult(
          { ok: true, job: completed, paths: artifactPaths, workspaceRelPaths: wsRelPaths, embed },
          `Done 540p preview: ${wsRelPaths.join(', ')} (${artifactPaths[0] || ''})\nembed: ${embed}`,
        );
        return 0;
      }

      if (sub === 'export') {
        const presets = flags.all
          ? ALL_SOCIAL_PRESETS
          : [
              PRESET_ALIASES[String(flags.preset || 'youtube')] ||
                String(flags.preset || 'hero_16x9_master'),
            ];
        const jobs = [];
        const embeds = [];
        for (const preset of presets) {
          const startRes = await apiFetch(
            baseUrl,
            `/api/projects/${encodeURIComponent(slug)}/exports`,
            {
              method: 'POST',
              json: {
                preset,
                ...(flags.start !== undefined ? { startSec: parseNumberFlag(flags, 'start') } : {}),
                ...(flags.end !== undefined ? { endSec: parseNumberFlag(flags, 'end') } : {}),
                ...(flags.fps !== undefined ? { fps: parseNumberFlag(flags, 'fps') } : {}),
              },
            },
          );
          const embed = buildRenderProgressEmbedTag(slug, startRes.jobId);
          embeds.push(embed);
          if (flags['no-wait']) {
            jobs.push({ id: startRes.jobId, preset, status: startRes.status || 'queued', embed });
            continue;
          }
          if (!jsonMode) {
            stdout(`embed: ${embed}\n`);
          }
          const doneJob = await waitForExportJob(baseUrl, startRes.jobId, {
            emitProgress: (line) => stdout(`${line}\n`),
            jsonMode,
          });
          jobs.push(doneJob);
        }
        if (flags['no-wait']) {
          printResult(
            { ok: true, jobs, embed: embeds[0] || null, embeds },
            jobs.map((j) => `Started [${j.preset}] (${j.id})\nembed: ${j.embed}`).join('\n'),
          );
          return 0;
        }
        printResult(
          { ok: true, jobs, embed: embeds[0] || null, embeds },
          jobs
            .map(
              (j, i) =>
                `Done [${j.preset}]: ${j.outputs.map((o) => o.relPath).join(', ')}\nembed: ${embeds[i]}`,
            )
            .join('\n'),
        );
        return 0;
      }

      throw new CliError(`Unknown render subcommand '${sub}'; valid subcommands: preview, export.`);
    }

    // ------------------------------------------------------------------------
    // undo [entryId]
    // ------------------------------------------------------------------------
    if (cmd === 'undo') {
      let entryId = sub;
      const actor = buildActor(flags, env);
      if (!entryId) {
        const logRes = await apiFetch(baseUrl, `/api/projects/${encodeURIComponent(slug)}/log?limit=20`);
        const latest = (logRes.entries || []).find(
          (e) =>
            !e.undoneAt &&
            !String(e.summary || '').startsWith('undo ') &&
            (!e.actor?.kind || e.actor.kind === actor.kind),
        );
        if (!latest) throw new CliError(`Nothing to undo for actor '${actor.kind}' in project changeLog.`);
        entryId = latest.id;
      }
      const res = await apiFetch(
        baseUrl,
        `/api/projects/${encodeURIComponent(slug)}/ops/${encodeURIComponent(entryId)}/undo`,
        { method: 'POST', json: { actor } },
      );
      printMutation(res, `Undid '${entryId}' -> rev ${res.revision}.`);
      return 0;
    }

    // ------------------------------------------------------------------------
    // log [--limit N]
    // ------------------------------------------------------------------------
    if (cmd === 'log') {
      const limit = parseNumberFlag(flags, 'limit', { defaultValue: 20 });
      const res = await apiFetch(baseUrl, `/api/projects/${encodeURIComponent(slug)}/log?limit=${limit}`);
      const lines = (res.entries || []).map(
        (e) =>
          `${e.id}  rev=${e.revision}  ${e.actor?.kind}:${e.actor?.name || e.actor?.tab || '-'}  ${e.summary}${e.undoneAt ? ' [UNDONE]' : ''}`,
      );
      printResult(res, lines.join('\n') || 'No changeLog entries.');
      return 0;
    }

}
