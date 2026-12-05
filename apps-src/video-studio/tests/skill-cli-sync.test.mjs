import fsp from 'node:fs/promises';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

const WORKSPACE_ROOT = process.cwd();
const SKILL_PATH = path.join(WORKSPACE_ROOT, 'SKILL.md');
const CLI_SOURCE_FILES = [
  'vs-cli.mjs',
  'cli-global-commands.mjs',
  'cli-project-commands.mjs',
  'cli-clip-commands.mjs',
  'cli-timeline-commands.mjs',
  'cli-render-commands.mjs',
  'cli-inspect-commands.mjs',
];
const BIN_PATH = path.join(WORKSPACE_ROOT, 'bin', 'vs.mjs');

// Commands that take a subcommand token as their second positional argument
const SUBCOMMAND_PARENTS = new Set([
  'projects',
  'tracks',
  'media',
  'library',
  'audio',
  'clips',
  'clip',
  'ops',
  'effect',
  'transition',
  'blend',
  'caption',
  'captions',
  'overlay',
  'slots',
  'slot',
  'rough-cut',
  'scene',
  'format',
  'gen',
  'queue',
  'ref',
  'camera',
  'comments',
  'config',
  'engine',
  'recipe',
  'gate',
  'shot',
  'render',
]);

// Commands that take a third-level subcommand (e.g. `vs slot take add|select`)
const NESTED_SUBCOMMAND_PARENTS = new Set(['slot take']);

const FORBIDDEN_PATTERNS = [
  { label: 'BLACKSTAR', regex: /BLACKSTAR/i },
  { label: 'ROG', regex: /\bROG\b/ },
  { label: 'MiniMax', regex: /MiniMax/i },
  { label: 'H3', regex: /\bH3\b/ },
  { label: 'LTX', regex: /\bLTX\b/ },
  { label: 'Animo', regex: /Animo/i },
  { label: 'Reel', regex: /\bReel\b/ },
  { label: 'Rita', regex: /\bRita\b/i },
  { label: 'C:/Developer', regex: /C:[/\\]Developer/i },
  { label: 'ts.net', regex: /ts\.net/i },
  { label: ':7801', regex: /:7801\b/ },
  { label: ':7821', regex: /:7821\b/ },
  { label: ':7841', regex: /:7841\b/ },
  { label: ':8767', regex: /:8767\b/ },
  { label: ':8768', regex: /:8768\b/ },
  { label: 'picture_1', regex: /\bpicture_1\b/i },
  { label: 'RTX 4090', regex: /RTX\s*4090/i },
  { label: 'Reviewer', regex: /\bReviewer\b/i },
  { label: 'Sora', regex: /\bSora\b/i },
  { label: 'Milo', regex: /\bMilo\b/i },
  { label: 'Cora', regex: /\bCora\b/i },
  { label: 'Kael', regex: /\bKael\b/i },
  { label: 'Taro', regex: /\bTaro\b/i },
  { label: 'app_ba80dfe3', regex: /app_ba80dfe3/i },
  { label: 'C:/Users/Example', regex: /C:[/\\]Users[/\\]Example/i },
  { label: '127.0.0.1:5xxxx', regex: /127\.0\.0\.1:5\d{4}\b/ },
];

/**
 * Parse every `vs <cmd> [subcmd [subsubcmd]]` invocation from fenced code blocks
 * and inline code spans in SKILL.md, plus verb listings in the Section 4 tables.
 */
function extractSkillVsCommands(markdown) {
  const invocations = new Set();

  const recordLine = (line) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) return;
    const match = trimmed.match(/^vs(?:\s+(.*))?$/);
    if (!match) return;
    const rest = (match[1] || '').trim();
    if (!rest) return;

    // Strip leading global flags before the command verb (e.g., `vs --json status`)
    const tokens = rest.split(/\s+/);
    const positionals = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (tok.startsWith('-')) {
        if (['--project', '-p', '--expect-rev', '--actor-kind', '--actor-name', '--actor-tab', '--actor-task', '--workspace'].includes(tok)) {
          i += 1;
        }
        continue;
      }
      positionals.push(tok);
    }

    if (positionals.length === 0) return;
    const cmd = positionals[0];
    if (!/^[a-z][a-z0-9-]*$/.test(cmd)) return;

    if (!SUBCOMMAND_PARENTS.has(cmd)) {
      invocations.add(cmd);
      return;
    }

    const sub = positionals[1];
    if (!sub || sub.startsWith('<') || sub.startsWith('[')) {
      invocations.add(cmd);
      return;
    }

    const twoWord = `${cmd} ${sub}`;
    if (NESTED_SUBCOMMAND_PARENTS.has(twoWord)) {
      const sub2 = positionals[2];
      if (sub2 && /^[a-z][a-z0-9-]*$/.test(sub2)) {
        invocations.add(`${twoWord} ${sub2}`);
        return;
      }
    }

    if (/^[a-z][a-z0-9-]*$/.test(sub)) {
      invocations.add(twoWord);
    } else {
      invocations.add(cmd);
    }
  };

  // 1. Fenced code blocks
  const fenceRegex = /```[^\n]*\n([\s\S]*?)```/g;
  let fenceMatch;
  while ((fenceMatch = fenceRegex.exec(markdown)) !== null) {
    for (const line of fenceMatch[1].split(/\r?\n/)) {
      recordLine(line);
    }
  }

  // 2. Inline code spans (`vs ...`)
  const inlineRegex = /`([^`\n]+)`/g;
  let inlineMatch;
  while ((inlineMatch = inlineRegex.exec(markdown)) !== null) {
    const span = inlineMatch[1].trim();
    if (/^vs\s+/.test(span)) {
      // Handle pipe-grouped inline docs like `vs comments reply|resolve`
      const parts = span.split(/\s+/);
      if (parts.length >= 3 && parts[2].includes('|') && !parts[2].startsWith('-')) {
        for (const alt of parts[2].split('|')) {
          recordLine(`vs ${parts[1]} ${alt}`);
        }
      } else {
        recordLine(span);
      }
    }
  }

  // 3. Section 4 CLI Reference table "Verbs" column (`| Group | Verbs | Example |`)
  const lines = markdown.split(/\r?\n/);
  for (const line of lines) {
    if (!line.startsWith('|')) continue;
    const cells = line.split('|').map((c) => c.trim()).filter(Boolean);
    if (cells.length !== 3) continue;
    if (cells[0] === 'Group' || /^[-:]+$/.test(cells[0])) continue;
    const verbsCell = cells[1];
    const codeSpans = [...verbsCell.matchAll(/`([^`]+)`/g)].map((m) => m[1].trim());
    for (const entry of codeSpans) {
      const spaceIdx = entry.indexOf(' ');
      if (spaceIdx === -1) {
        recordLine(`vs ${entry}`);
      } else {
        const head = entry.slice(0, spaceIdx).trim();
        const tail = entry.slice(spaceIdx + 1).trim();
        for (const alt of tail.split('|')) {
          recordLine(`vs ${head} ${alt.trim()}`);
        }
      }
    }
  }

  return [...invocations].sort();
}

/**
 * Inspect the CLI entry point and command modules to collect every implemented top-level command
 * and subcommand, plus validate against `COMMAND_HELP`.
 */
function extractCliRegistry(cliSource) {
  const topCommands = new Set();
  const subcommandsByParent = new Map();

  // Extract COMMAND_HELP keys
  const helpBlockMatch = cliSource.match(/const COMMAND_HELP = \{([\s\S]*?)\n\};/);
  expect(helpBlockMatch, 'COMMAND_HELP object must exist in src/cli/vs-cli.mjs').toBeTruthy();
  const helpKeys = new Set();
  const keyRegex = /^\s*(?:'([^']+)'|([a-z][a-z0-9-]*))\s*:/gm;
  let km;
  while ((km = keyRegex.exec(helpBlockMatch[1])) !== null) {
    const key = km[1] || km[2];
    helpKeys.add(key);
    topCommands.add(key.split(' ')[0]);
  }

  // Extract `cmd === '<name>'` checks from runCli
  const cmdRegex = /\bcmd\s*===\s*'([a-z][a-z0-9-]*)'/g;
  let cm;
  while ((cm = cmdRegex.exec(cliSource)) !== null) {
    topCommands.add(cm[1]);
  }

  // Extract explicit subcommand handlers per top-level block
  const recordSub = (parent, sub) => {
    if (!subcommandsByParent.has(parent)) subcommandsByParent.set(parent, new Set());
    subcommandsByParent.get(parent).add(sub);
  };

  // Match `if (cmd === 'x' && sub === 'y')`
  const inlineSubRegex = /if\s*\(\s*cmd\s*===\s*'([a-z][a-z0-9-]*)'\s*&&\s*sub\s*===\s*'([a-z][a-z0-9-]*)'\s*\)/g;
  let ism;
  while ((ism = inlineSubRegex.exec(cliSource)) !== null) {
    recordSub(ism[1], ism[2]);
  }

  // Match blocks starting at `if (cmd === 'x'` or `if (cmd === 'a' || cmd === 'b')`
  const blockStarts = [];
  const blockStartRegex = /^    if\s*\(([^)]*\bcmd\s*===[^)]*)\)\s*\{/gm;
  let bm;
  while ((bm = blockStartRegex.exec(cliSource)) !== null) {
    const parents = [...bm[1].matchAll(/cmd\s*===\s*'([a-z][a-z0-9-]*)'/g)].map((m) => m[1]);
    blockStarts.push({ parents, index: bm.index });
  }

  for (let i = 0; i < blockStarts.length; i++) {
    const start = blockStarts[i].index;
    const end = i + 1 < blockStarts.length ? blockStarts[i + 1].index : cliSource.length;
    const slice = cliSource.slice(start, end);
    const subs = [...slice.matchAll(/\bsub\s*(?:===|!==)\s*'([a-z][a-z0-9-]*)'/g)].map((m) => m[1]);
    const takeSubs = [...slice.matchAll(/\btakeSub\s*(?:===|!==)\s*'([a-z][a-z0-9-]*)'/g)].map((m) => m[1]);
    for (const parent of blockStarts[i].parents) {
      for (const s of subs) recordSub(parent, s);
      for (const ts of takeSubs) recordSub(parent, `take ${ts}`);
    }
  }

  // `clips list` is accepted by the bare `if (cmd === 'clips')` handler (and documented in COMMAND_HELP.clips)
  if (topCommands.has('clips')) {
    recordSub('clips', 'list');
  }

  return { topCommands, subcommandsByParent, helpKeys };
}

describe('SKILL.md <-> vs CLI Synchronization & Structure', () => {
  it('contains all 8 required sections and the "Seeing the project" subsection', async () => {
    const skillMd = await fsp.readFile(SKILL_PATH, 'utf8');

    const requiredHeadings = [
      /^##\s+1\.\s+What the app is for\b/m,
      /^##\s+2\.\s+When to use it\b/m,
      /^##\s+3\.\s+Quick start\b/m,
      /^##\s+4\.\s+CLI reference\b/m,
      /^##\s+5\.\s+Core workflow end to end\b/m,
      /^###\s+Seeing the project\b/m,
      /^##\s+6\.\s+Data model essentials\b/m,
      /^##\s+7\.\s+Owner surface\b/m,
      /^##\s+8\.\s+Limits and troubleshooting\b/m,
    ];

    for (const pattern of requiredHeadings) {
      expect(skillMd, `SKILL.md missing required heading matching ${pattern}`).toMatch(pattern);
    }

    expect(skillMd).toContain('docs/TIMELINE-FORMAT.md');
    expect(skillMd).toContain('domios app inspect video-studio');
    expect(skillMd).toContain('vs contact-sheet --per act');
    expect(skillMd).toContain('vs --help');
  });

  it('every vs verb and subcommand named in SKILL.md exists in src/cli/vs-cli.mjs and responds to --help', async () => {
    const [skillMd, cliSource] = await Promise.all([
      fsp.readFile(SKILL_PATH, 'utf8'),
      Promise.all(CLI_SOURCE_FILES.map((file) => fsp.readFile(path.join(WORKSPACE_ROOT, 'src', 'cli', file), 'utf8')))
        .then((sources) => sources.join('\n')),
    ]);

    const skillVerbs = extractSkillVsCommands(skillMd);
    expect(skillVerbs.length).toBeGreaterThan(30);

    const { topCommands, subcommandsByParent } = extractCliRegistry(cliSource);

    // 1. Assert every extracted verb / subverb exists in src/cli/vs-cli.mjs
    const missing = [];
    const topLevelReferenced = new Set();

    for (const spec of skillVerbs) {
      const parts = spec.split(' ');
      const cmd = parts[0];
      topLevelReferenced.add(cmd);

      if (!topCommands.has(cmd)) {
        missing.push(`Missing top-level CLI command: "vs ${spec}"`);
        continue;
      }

      if (parts.length >= 2) {
        const subSpec = parts.slice(1).join(' ');
        const knownSubs = subcommandsByParent.get(cmd);
        if (!knownSubs || !knownSubs.has(subSpec)) {
          missing.push(`Missing CLI subcommand: "vs ${spec}" (known for '${cmd}': ${knownSubs ? [...knownSubs].join(', ') : 'none'})`);
        }
      }
    }

    expect(missing).toEqual([]);

    // 2. Assert `node bin/vs.mjs --help` succeeds and lists the CLI
    const rootHelp = execFileSync(process.execPath, [BIN_PATH, '--help'], {
      encoding: 'utf8',
      timeout: 10_000,
      windowsHide: true,
    });
    expect(rootHelp).toContain('vs — Video Studio CLI');

    // 3. Assert `node bin/vs.mjs <cmd> --help` exits 0 for every top-level command named in SKILL.md
    for (const cmd of [...topLevelReferenced].sort()) {
      const out = execFileSync(process.execPath, [BIN_PATH, cmd, '--help'], {
        encoding: 'utf8',
        timeout: 10_000,
        windowsHide: true,
      });
      expect(out.trim().length, `Expected non-empty help text for "vs ${cmd} --help"`).toBeGreaterThan(0);
      expect(out).toContain('Usage: vs');
    }
  });

  it('SKILL.md passes the generalization guardrail with zero forbidden identifiers', async () => {
    const skillMd = await fsp.readFile(SKILL_PATH, 'utf8');
    const lines = skillMd.split(/\r?\n/);
    const violations = [];

    lines.forEach((line, idx) => {
      for (const rule of FORBIDDEN_PATTERNS) {
        if (rule.regex.test(line)) {
          violations.push(`SKILL.md:${idx + 1} matched forbidden identifier "${rule.label}": ${line.trim()}`);
        }
      }
    });

    expect(violations).toEqual([]);
  });
});
