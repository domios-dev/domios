import path from 'node:path';
import { CliError, parseNumberFlag, parseCoercedValue, readContext, writeContext, apiFetch, resolveProjectSlug, readJsonInputSyncOrFile, setDottedKey, getDottedKey } from './cli-support.mjs';

export async function runGlobalCommand({ stdinText, flags, jsonPayloadStr, contextPath, baseUrl, cmd, sub, rest, slug, printResult }) {
    if (cmd === 'projects') {
      if (sub === 'list' || sub === 'ls' || !sub) {
        const res = await apiFetch(baseUrl, '/api/projects');
        const ctx = await readContext(contextPath);
        const lines = (res.projects || []).map(
          (p) =>
            `${ctx.project === p.slug ? '*' : ' '} ${p.slug}  rev=${p.revision}  ${p.aspectRatio}  ${p.durationSec}s  "${p.title}"`,
        );
        printResult(
          { ok: true, activeProject: ctx.project || null, projects: res.projects || [] },
          lines.length ? lines.join('\n') : 'No projects found.',
        );
        return 0;
      }

      if (sub === 'new') {
        const slug = rest[0];
        if (!slug) throw new CliError('Usage: vs projects new <slug> [--title "..."].');
        const payload = {
          slug,
          title: typeof flags.title === 'string' ? flags.title : slug,
          ...(typeof flags.description === 'string' ? { description: flags.description } : {}),
          ...(typeof flags.aspect === 'string' ? { aspectRatio: flags.aspect } : {}),
          ...(flags.fps !== undefined ? { fps: parseNumberFlag(flags, 'fps') } : {}),
          ...(typeof flags.theme === 'string' ? { theme: flags.theme } : {}),
        };
        const res = await apiFetch(baseUrl, '/api/projects', { method: 'POST', json: payload });
        printResult(res, `Created project '${res.slug}' (rev 0).`);
        return 0;
      }

      if (sub === 'use') {
        const slug = rest[0];
        if (!slug) throw new CliError('Usage: vs projects use <slug>.');
        await apiFetch(baseUrl, `/api/projects/${encodeURIComponent(slug)}`);
        await writeContext(contextPath, { project: slug });
        printResult({ ok: true, activeProject: slug }, `Active project set to '${slug}'.`);
        return 0;
      }

      if (sub === 'rm' || sub === 'delete') {
        const slug = rest[0];
        if (!slug) throw new CliError('Usage: vs projects rm <slug>.');
        const res = await apiFetch(baseUrl, `/api/projects/${encodeURIComponent(slug)}`, { method: 'DELETE' });
        const ctx = await readContext(contextPath);
        if (ctx.project === slug) {
          await writeContext(contextPath, { project: null });
        }
        printResult(res, `Deleted project '${slug}'.`);
        return 0;
      }

      if (sub === 'rename') {
        const slug = rest[0];
        const title = typeof flags.title === 'string' ? flags.title : undefined;
        const newSlug = typeof flags['new-slug'] === 'string' ? flags['new-slug'] : undefined;
        if (!slug || (!title && !newSlug)) {
          throw new CliError('Usage: vs projects rename <slug> --title <title> [--new-slug <newSlug>].');
        }
        const res = await apiFetch(baseUrl, `/api/projects/${encodeURIComponent(slug)}/rename`, {
          method: 'PATCH',
          json: {
            ...(title ? { title } : {}),
            ...(newSlug ? { newSlug } : {}),
          },
        });
        const ctx = await readContext(contextPath);
        if (newSlug && ctx.project === slug) {
          await writeContext(contextPath, { project: res.slug });
        }
        printResult(
          flags.full ? res : { ok: true, slug: res.slug, title: res.project?.metadata?.title, revision: res.project?.metadata?.revision },
          `Renamed project '${slug}' -> '${res.slug}' ("${res.project?.metadata?.title || title || res.slug}").`,
        );
        return 0;
      }

      if (sub === 'duplicate' || sub === 'dup') {
        const slug = rest[0];
        const newSlug = typeof flags['new-slug'] === 'string' ? flags['new-slug'] : rest[1];
        const title = typeof flags.title === 'string' ? flags.title : undefined;
        if (!slug || !newSlug) {
          throw new CliError('Usage: vs projects duplicate <slug> --new-slug <newSlug> [--title <title>].');
        }
        const res = await apiFetch(baseUrl, `/api/projects/${encodeURIComponent(slug)}/duplicate`, {
          method: 'POST',
          json: { newSlug, ...(title ? { title } : {}) },
        });
        printResult(
          flags.full ? res : { ok: true, slug: res.slug, title: res.project?.metadata?.title, revision: res.project?.metadata?.revision },
          `Duplicated project '${slug}' -> '${res.slug}'.`,
        );
        return 0;
      }

      throw new CliError(`Unknown projects subcommand '${sub}'; valid subcommands: list, new, use, rm, rename, duplicate.`);
    }

    // ------------------------------------------------------------------------
    // doctor
    // ------------------------------------------------------------------------
    if (cmd === 'doctor') {
      const health = await apiFetch(baseUrl, '/api/health');
      let projectSlug = null;
      let lint = null;
      try {
        projectSlug = await resolveProjectSlug({ baseUrl, flags, contextPath });
        lint = await apiFetch(baseUrl, `/api/projects/${encodeURIComponent(projectSlug)}/lint`);
      } catch {
        // optional if no projects
      }
      const report = {
        ok: Boolean(health.ok && health.ffmpeg?.available && health.ffprobe?.available),
        apiBase: baseUrl,
        workspace: health.workspace,
        ffmpeg: health.ffmpeg,
        ffprobe: health.ffprobe,
        browser: health.browser,
        activeProject: projectSlug,
        lint: lint ? { ok: lint.ok, errors: lint.errorCount, warnings: lint.warningCount } : null,
      };
      printResult(
        report,
        [
          `backend:  ${baseUrl} (ok)`,
          `ffmpeg:   ${health.ffmpeg?.available ? health.ffmpeg.version : 'MISSING'}`,
          `ffprobe:  ${health.ffprobe?.available ? health.ffprobe.version : 'MISSING'}`,
          `browser:  ${health.browser?.available ? health.browser.channel : 'MISSING'}`,
          `project:  ${projectSlug || '(none)'}${lint ? ` (lint errors=${lint.errorCount}, warnings=${lint.warningCount})` : ''}`,
        ].join('\n'),
      );
      return 0;
    }

    // ------------------------------------------------------------------------
    // config get | set | test
    // ------------------------------------------------------------------------
    if (cmd === 'config') {
      if (sub === 'get' || !sub) {
        const res = await apiFetch(baseUrl, '/api/config');
        const keyPath = rest[0] || (typeof flags.key === 'string' ? flags.key : null);
        if (keyPath) {
          const val = getDottedKey(res.config, keyPath);
          printResult(
            { ok: true, key: keyPath, value: val ?? null },
            `${keyPath} = ${JSON.stringify(val ?? null)}`,
          );
        } else {
          printResult(res, JSON.stringify(res.config, null, 2));
        }
        return 0;
      }

      if (sub === 'set') {
        let patch;
        const rawPatchJson = typeof flags.patch === 'string' ? flags.patch : jsonPayloadStr;
        if (typeof flags.file === 'string') {
          try {
            patch = readJsonInputSyncOrFile(flags.file, stdinText);
          } catch {
            throw new CliError(`Failed to read JSON config patch from ${flags.file}.`);
          }
        } else if (typeof rawPatchJson === 'string') {
          try {
            patch = JSON.parse(rawPatchJson);
          } catch {
            throw new CliError('Flag --patch / --json must be valid JSON.');
          }
        } else {
          const keyPath = rest[0];
          const rawVal = rest[1];
          if (!keyPath || rawVal === undefined) {
            throw new CliError('Usage: vs config set <key.path> <value> or vs config set --patch \'{...}\' or --file <patch.json>.');
          }
          patch = setDottedKey({}, keyPath, parseCoercedValue(rawVal));
        }
        const res = await apiFetch(baseUrl, '/api/config', { method: 'PATCH', json: patch });
        printResult(res, `Updated studio config at ${res.configPath}.`);
        return 0;
      }

      if (sub === 'test') {
        const nodeId = rest[0] || (typeof flags.node === 'string' ? flags.node : null);
        if (!nodeId) throw new CliError('Usage: vs config test <nodeId>.');
        const res = await apiFetch(
          baseUrl,
          `/api/config/nodes/${encodeURIComponent(nodeId)}/test`,
          { method: 'POST', json: {} },
        );
        printResult(res, res.message);
        return 0;
      }

      throw new CliError(`Unknown config subcommand '${sub}'; valid subcommands: get, set, test.`);
    }

    // ------------------------------------------------------------------------
    // engine ls | show | add | validate
    // ------------------------------------------------------------------------
    if (cmd === 'engine') {
      if (sub === 'ls' || sub === 'list' || !sub) {
        const res = await apiFetch(baseUrl, '/api/engines');
        const lines = (res.engines || []).map(
          (e) => `${e.id}  v${e.version}  [${e.transport?.kind}]  "${e.name}"  (${(e.recipes || []).length} recipe(s))`,
        );
        printResult(res, lines.join('\n') || 'No engines registered.');
        return 0;
      }

      if (sub === 'show') {
        const id = rest[0];
        if (!id) throw new CliError('Usage: vs engine show <id>.');
        const res = await apiFetch(baseUrl, `/api/engines/${encodeURIComponent(id)}`);
        printResult(res, JSON.stringify(res.engine, null, 2));
        return 0;
      }

      if (sub === 'add') {
        const target = rest[0] || (typeof flags.file === 'string' ? flags.file : null);
        if (!target) throw new CliError('Usage: vs engine add <manifest.json|->.');
        let manifest;
        try {
          manifest = readJsonInputSyncOrFile(target, stdinText);
        } catch {
          throw new CliError(`Engine manifest '${target}' is not valid JSON.`);
        }
        const res = await apiFetch(baseUrl, '/api/engines', { method: 'POST', json: manifest });
        printResult(res, `Registered engine '${res.engine.id}' (v${res.engine.version}).`);
        return 0;
      }

      if (sub === 'validate') {
        const target = rest[0] || (typeof flags.file === 'string' ? flags.file : null);
        if (!target) throw new CliError('Usage: vs engine validate <manifest.json|->.');
        let manifest;
        try {
          manifest = readJsonInputSyncOrFile(target, stdinText);
        } catch {
          throw new CliError(`Engine manifest '${target}' is not valid JSON.`);
        }
        const res = await apiFetch(baseUrl, '/api/engines/validate', { method: 'POST', json: manifest });
        if (!res.valid) {
          const summary = (res.errors || []).map((e) => `${e.pointer || '/'}: ${e.message}`).join('; ');
          printResult(res, `INVALID: ${summary}`);
          return 1;
        }
        printResult(res, 'Valid engine adapter manifest.');
        return 0;
      }

      throw new CliError(`Unknown engine subcommand '${sub}'; valid subcommands: ls, show, add, validate.`);
    }

    // ------------------------------------------------------------------------
    // recipe ls | add
    // ------------------------------------------------------------------------
    if (cmd === 'recipe') {
      if (sub === 'ls' || sub === 'list' || !sub) {
        const engineId = typeof flags.engine === 'string' ? flags.engine : rest[0];
        if (!engineId) throw new CliError('Usage: vs recipe ls <engineId>.');
        const res = await apiFetch(baseUrl, `/api/engines/${encodeURIComponent(engineId)}/recipes`);
        const lines = (res.recipes || []).map((r) => `${r.id}  "${r.name}"`);
        printResult(res, lines.join('\n') || `No recipes for engine '${engineId}'.`);
        return 0;
      }

      if (sub === 'add') {
        const engineId = typeof flags.engine === 'string' ? flags.engine : rest[0];
        if (!engineId) throw new CliError('Usage: vs recipe add <engineId> [<recipe.json|->] [--id <id> --name <n> --params \'{...}\'].');
        let recipe;
        const fileArg = typeof flags.file === 'string' ? flags.file : (typeof flags.engine === 'string' ? rest[0] : rest[1]);
        if (fileArg) {
          try {
            recipe = readJsonInputSyncOrFile(fileArg, stdinText);
          } catch {
            throw new CliError(`Recipe file '${fileArg}' is not valid JSON.`);
          }
        } else {
          const id = typeof flags.id === 'string' ? flags.id : null;
          const name = typeof flags.name === 'string' ? flags.name : id;
          if (!id) throw new CliError('Usage: vs recipe add <engineId> --id <id> --name <name> [--params \'{...}\'].');
          let params = {};
          if (typeof flags.params === 'string') {
            try {
              params = JSON.parse(flags.params);
            } catch {
              throw new CliError('Flag --params must be valid JSON.');
            }
          }
          recipe = {
            id,
            name,
            ...(typeof flags.description === 'string' ? { description: flags.description } : {}),
            params,
          };
        }
        const res = await apiFetch(
          baseUrl,
          `/api/engines/${encodeURIComponent(engineId)}/recipes`,
          { method: 'POST', json: recipe },
        );
        printResult(res, `Saved recipe '${res.recipe.id}' on engine '${engineId}'.`);
        return 0;
      }

      throw new CliError(`Unknown recipe subcommand '${sub}'; valid subcommands: ls, add.`);
    }

    // ------------------------------------------------------------------------
    // gate set
    // ------------------------------------------------------------------------
    if (cmd === 'gate') {
      if (sub === 'set') {
        const id = typeof flags.id === 'string' ? flags.id : rest[0];
        const stage = typeof flags.stage === 'string' ? flags.stage : null;
        if (!id || !stage) {
          throw new CliError('Usage: vs gate set --id <id> --stage <stage> [--name <name>] [--verdicts Pass,Fail] [--blocks queue|export|none].');
        }
        const name = typeof flags.name === 'string' ? flags.name : id;
        const verdictWords =
          typeof flags.verdicts === 'string'
            ? flags.verdicts.split(',').map((s) => s.trim()).filter(Boolean)
            : ['Pass', 'Fail'];
        const blocks = typeof flags.blocks === 'string' ? flags.blocks : 'none';
        const cfgRes = await apiFetch(baseUrl, '/api/config');
        const gates = [...(cfgRes.config.gates || [])];
        const nextGate = { id, name, stage, verdictWords, blocks };
        const existingIdx = gates.findIndex((g) => g.id === id);
        if (existingIdx >= 0) gates[existingIdx] = nextGate;
        else gates.push(nextGate);
        const res = await apiFetch(baseUrl, '/api/config', { method: 'PATCH', json: { gates } });
        printResult({ ok: true, gate: nextGate, config: res.config }, `Saved gate '${id}' (stage=${stage}, blocks=${blocks}).`);
        return 0;
      }
      throw new CliError(`Unknown gate subcommand '${sub}'; valid subcommands: set.`);
    }

}
