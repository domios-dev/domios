import { parseCliArgs } from './args.mjs';
import { readProjectContext, resolveProject } from './context.mjs';
import { discoverBackend } from './discover.mjs';
import { CliExitError, oneSentence } from './errors.mjs';
import { createCliApi } from './http.mjs';
import { loadCliRegistry } from './registry.mjs';
import { fetchWithRetry, resolveRetryBudgetMs } from './retry.mjs';

export const GLOBAL_FLAGS = new Set([
  'json',
  'as',
  'project',
  'expect-rev',
  'dry-run',
  'note',
  'help',
  'detail',
  'max-lines',
]);

const SEMANTIC_FLAG_SUGGESTIONS = {
  at: ['pos', 'start'],
  pos: ['at', 'start'],
  position: ['pos', 'at', 'start'],
  start: ['at', 'pos', 'range'],
  length: ['len', 'dur'],
  len: ['dur', 'length'],
  duration: ['dur', 'len'],
  dur: ['len'],
  velocity: ['vel'],
  vol: ['gain', 'vel'],
  volume: ['gain'],
  db: ['gain'],
  output: ['out'],
  file: ['out'],
  sample: ['smp'],
  pattern: ['pat'],
  instrument: ['inst'],
  width: ['w'],
  height: ['h'],
  rev: ['expect-rev'],
  revision: ['rev', 'expect-rev'],
};

const USAGE_FLAG_RE = /(?:^|[\s[|,(])--([a-zA-Z0-9][a-zA-Z0-9_-]*)/g;

export function extractAllowedFlags(verbDef) {
  const verbSpecific = new Set();
  if (typeof verbDef?.usage === 'string') {
    for (const match of verbDef.usage.matchAll(USAGE_FLAG_RE)) {
      verbSpecific.add(match[1]);
    }
  }
  if (Array.isArray(verbDef?.flags)) {
    for (const raw of verbDef.flags) {
      if (typeof raw !== 'string') continue;
      const cleaned = raw.replace(/^--/, '').trim();
      if (cleaned) verbSpecific.add(cleaned);
    }
  }
  const all = new Set(GLOBAL_FLAGS);
  for (const f of verbSpecific) {
    all.add(f);
  }
  return { all, verbSpecific };
}

function levenshtein(a, b) {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  const prev = new Array(n + 1);
  const curr = new Array(n + 1);
  for (let j = 0; j <= n; j += 1) prev[j] = j;
  for (let i = 1; i <= m; i += 1) {
    curr[0] = i;
    for (let j = 1; j <= n; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    for (let j = 0; j <= n; j += 1) prev[j] = curr[j];
  }
  return prev[n];
}

export function suggestFlag(unknown, allowedSet, verbSpecificSet = new Set()) {
  const lower = unknown.toLowerCase();

  // 1. Check direct semantic synonyms first (preferring verb-specific flags)
  const synonyms = SEMANTIC_FLAG_SUGGESTIONS[lower];
  if (synonyms) {
    for (const cand of synonyms) {
      if (verbSpecificSet.has(cand)) return cand;
    }
    for (const cand of synonyms) {
      if (allowedSet.has(cand)) return cand;
    }
  }

  // 2. Fall back to edit distance / prefix match across allowed flags
  let best = null;
  let bestScore = Infinity;
  let bestIsVerb = false;

  for (const cand of allowedSet) {
    if (cand === 'help' && levenshtein(lower, 'help') > 1) continue;
    const candLower = cand.toLowerCase();
    const dist = levenshtein(lower, candLower);
    const maxLen = Math.max(lower.length, candLower.length);
    const isPrefix =
      lower.length >= 2 && (candLower.startsWith(lower) || lower.startsWith(candLower));
    const maxDist = Math.max(2, Math.floor(maxLen / 2));
    if (dist > maxDist && !isPrefix) continue;

    // Prefix matches get a slight score boost over unrelated equal-distance strings
    const score = isPrefix ? Math.min(dist, 1.5) : dist;
    const isVerb = verbSpecificSet.has(cand);
    if (
      score < bestScore ||
      (score === bestScore && isVerb && !bestIsVerb) ||
      (score === bestScore && isVerb === bestIsVerb && (best === null || cand < best))
    ) {
      best = cand;
      bestScore = score;
      bestIsVerb = isVerb;
    }
  }

  return best;
}

export function validateFlags(flags, nounName, verbName, verbDef) {
  const { all, verbSpecific } = extractAllowedFlags(verbDef);
  const cmdTitle = verbName && verbName !== 'default' ? `aus ${nounName} ${verbName}` : `aus ${nounName}`;

  for (const key of Object.keys(flags || {})) {
    if (all.has(key)) continue;
    const suggestion = suggestFlag(key, all, verbSpecific);
    const msg = suggestion
      ? `unknown flag --${key} for "${cmdTitle}"; did you mean --${suggestion}?`
      : `unknown flag --${key} for "${cmdTitle}"; run "${cmdTitle} --help" to see valid flags.`;
    throw new CliExitError(msg, 2);
  }
}

function formatGlobalHelp(nouns) {
  const lines = [
    'Audio Studio CLI (aus)',
    '',
    'Usage: aus <noun> [verb] [args...] [--project <slug>] [--json] [--help]',
    '',
    'Commands:',
  ];
  for (const [name, def] of [...nouns.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const verbNames = Object.keys(def.verbs || {}).filter((v) => v !== 'default');
    const verbsText = verbNames.length > 0 ? ` (${verbNames.join(' | ')})` : '';
    lines.push(`  ${name.padEnd(12)} ${def.summary || ''}${verbsText}`);
  }
  lines.push('');
  lines.push('Examples:');
  lines.push('  aus doctor --json');
  lines.push('  aus project new demo --title "Demo song"');
  lines.push('  aus sample add ./loop.wav --project demo --json');
  lines.push('  aus slice auto smp1 --project demo');
  lines.push('  aus open --project demo --target smp1');
  lines.push('');
  lines.push('Run "aus <noun> --help" or "aus <noun> <verb> --help" for verb options and examples.');
  return lines.join('\n');
}

function formatNounHelp(nounName, nounDef) {
  const verbs = nounDef.verbs || {};
  const verbKeys = Object.keys(verbs);
  if (verbKeys.length === 1 && verbKeys[0] === 'default') {
    return formatVerbHelp(nounName, null, verbs.default);
  }
  const lines = [
    `aus ${nounName} — ${nounDef.summary || ''}`,
    '',
    'Verbs:',
  ];
  for (const vName of verbKeys) {
    const v = verbs[vName];
    const label = vName === 'default' ? '(default)' : vName;
    lines.push(`  ${label.padEnd(12)} ${v.summary || ''}`);
  }
  lines.push('');
  lines.push('Examples:');
  for (const vName of verbKeys) {
    const ex = verbs[vName]?.examples?.[0];
    if (ex) lines.push(`  ${ex}`);
  }
  return lines.join('\n');
}

function formatVerbHelp(nounName, verbName, verbDef) {
  const title = verbName ? `aus ${nounName} ${verbName}` : `aus ${nounName}`;
  const lines = [
    `${title} — ${verbDef.summary || ''}`,
    '',
    `Usage: ${verbDef.usage || title}`,
  ];
  if (Array.isArray(verbDef.details) && verbDef.details.length > 0) {
    lines.push('');
    for (const d of verbDef.details) {
      lines.push(d);
    }
  }
  if (Array.isArray(verbDef.examples) && verbDef.examples.length > 0) {
    lines.push('');
    lines.push('Examples:');
    for (const ex of verbDef.examples) {
      lines.push(`  ${ex}`);
    }
  }
  return lines.join('\n');
}

const NO_BACKEND_COMMANDS = new Set(['open', 'project:use', 'essence:search', 'essence:show', 'storage:migration-dry-run', 'storage:migrate']);

export async function runCli(
  argv,
  opts = {},
) {
  const env = opts.env ?? process.env;
  const cwd = opts.cwd ?? process.cwd();
  const stdout = opts.stdout ?? process.stdout;
  const stderr = opts.stderr ?? process.stderr;

  try {
    const parsed = parseCliArgs(argv);
    const [nounName, ...restPos] = parsed._;
    const nouns = opts.nouns ?? (await loadCliRegistry({ domainsDir: opts.domainsDir, noun: nounName }));

    if (!nounName || (parsed.flags.help && !nounName)) {
      stdout.write(`${formatGlobalHelp(nouns)}\n`);
      return 0;
    }

    const nounDef = nouns.get(nounName);
    if (!nounDef) {
      throw new CliExitError(`Unknown command "${nounName}"; run "aus --help" to list commands.`, 2);
    }

    const verbs = nounDef.verbs || {};
    let verbName = null;
    let verbDef = null;
    let verbPositionals = restPos;

    if (restPos.length > 0 && Object.prototype.hasOwnProperty.call(verbs, restPos[0]) && restPos[0] !== 'default') {
      verbName = restPos[0];
      verbDef = verbs[verbName];
      verbPositionals = restPos.slice(1);
    } else if (Object.prototype.hasOwnProperty.call(verbs, 'default')) {
      verbName = 'default';
      verbDef = verbs.default;
    }

    if (parsed.flags.help) {
      if (verbDef && verbName && verbName !== 'default') {
        stdout.write(`${formatVerbHelp(nounName, verbName, verbDef)}\n`);
      } else {
        stdout.write(`${formatNounHelp(nounName, nounDef)}\n`);
      }
      return 0;
    }

    if (!verbDef) {
      const available = Object.keys(verbs).filter((v) => v !== 'default');
      const hint = available.length > 0 ? ` Available verbs: ${available.join(', ')}.` : '';
      const bad = restPos[0] ? `Unknown verb "${restPos[0]}" for "aus ${nounName}".` : `Missing verb for "aus ${nounName}".`;
      throw new CliExitError(`${bad}${hint}`, 2);
    }

    validateFlags(parsed.flags, nounName, verbName, verbDef);

    const cmdKey = verbName && verbName !== 'default' ? `${nounName}:${verbName}` : nounName;
    const needsBackend = !NO_BACKEND_COMMANDS.has(cmdKey);
    const retryBudgetMs = resolveRetryBudgetMs(opts, env);
    const retryState = { notified: false };

    let discovery = null;
    let baseUrl = '';
    if (needsBackend) {
      discovery = await discoverBackend(env, {
        retryBudgetMs,
        retryState,
        stderr,
        retryInitialDelayMs: opts.retryInitialDelayMs,
        retryMaxDelayMs: opts.retryMaxDelayMs,
      });
      baseUrl = discovery.baseUrl;
    }

    const flagProject = typeof parsed.flags.project === 'string' ? parsed.flags.project : undefined;
    let project;
    if (needsBackend) {
      project = await resolveProject({
        flagProject,
        env,
        cwd,
        listProjects: async () => {
          const res = await fetchWithRetry(`${baseUrl}/api/projects`, {}, {
            budgetMs: retryBudgetMs,
            stderr,
            retryState,
            initialDelayMs: opts.retryInitialDelayMs,
            maxDelayMs: opts.retryMaxDelayMs,
          });
          if (!res.ok) return [];
          const data = await res.json();
          return data?.projects ?? [];
        },
      });
    } else {
      project = flagProject || env.AUS_PROJECT?.trim() || (await readProjectContext(cwd));
    }

    const api = createCliApi({
      baseUrl,
      project,
      flags: parsed.flags,
      env,
      cwd,
      stdout,
      stderr,
      discovery,
      retryBudgetMs,
      retryState,
      retryInitialDelayMs: opts.retryInitialDelayMs,
      retryMaxDelayMs: opts.retryMaxDelayMs,
    });

    await verbDef.run({ _: verbPositionals, flags: parsed.flags }, api);
    return 0;
  } catch (err) {
    if (err instanceof CliExitError) {
      stderr.write(`${err.message}\n`);
      return err.exitCode;
    }
    stderr.write(`${oneSentence(err?.message || String(err))}\n`);
    return 1;
  }
}
