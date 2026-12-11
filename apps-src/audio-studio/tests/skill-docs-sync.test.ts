import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadCliRegistry } from '../src/cli/registry.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');

const REQUIRED_SECTIONS = [
  'What it is for',
  'When to use it',
  'Quick start',
  'CLI reference',
  'Core workflow',
  'Data model essentials',
  'Owner surface',
  'Limits and troubleshooting',
];

function parseH2Sections(markdown: string): Array<{ title: string; body: string }> {
  const lines = markdown.split(/\r?\n/);
  const sections: Array<{ title: string; body: string }> = [];
  let inFence = false;
  let current: { title: string; lines: string[] } | null = null;

  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      if (current) current.lines.push(line);
      continue;
    }
    if (!inFence) {
      const m = /^##\s+(.+?)\s*$/.exec(line);
      if (m) {
        if (current) {
          sections.push({ title: current.title, body: current.lines.join('\n') });
        }
        current = { title: m[1], lines: [] };
        continue;
      }
    }
    if (current) current.lines.push(line);
  }
  if (current) {
    sections.push({ title: current.title, body: current.lines.join('\n') });
  }
  return sections;
}

/**
 * Extract all concrete `aus <noun> [verb]` invocations from code blocks and inline code
 * in SKILL.md, ignoring placeholders like `<noun>` or flags like `--help`.
 */
function extractAusInvocations(markdown: string): Array<{ raw: string; noun: string; second?: string }> {
  const results: Array<{ raw: string; noun: string; second?: string }> = [];

  // Match inline code snippets (`aus ...`) and lines inside fenced bash blocks
  const snippets: string[] = [];
  const lines = markdown.split(/\r?\n/);
  let inFence = false;
  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      // Split shell pipelines/chains if any
      for (const seg of trimmed.split(/\s*(?:\||&&|;)\s*/)) {
        if (/^aus\s+/.test(seg.trim())) {
          snippets.push(seg.trim());
        }
      }
    } else {
      const inlineRe = /`([^`]+)`/g;
      let match: RegExpExecArray | null;
      while ((match = inlineRe.exec(line)) !== null) {
        const inner = match[1].trim();
        if (/^aus\s+/.test(inner)) {
          snippets.push(inner);
        }
      }
    }
  }

  for (const snip of snippets) {
    const tokens = snip.split(/\s+/);
    const noun = tokens[1];
    if (!noun || noun.startsWith('-') || noun.startsWith('<') || noun.startsWith('[')) {
      continue;
    }
    const second = tokens[2];
    const cleanSecond =
      second && !second.startsWith('-') && !second.startsWith('<') && !second.startsWith('[') && !second.startsWith('"')
        ? second
        : undefined;
    results.push({ raw: snip, noun, second: cleanSecond });
  }

  return results;
}

describe('SKILL.md, domios-app.json, CLI registry, and ADR licence sync', () => {
  const skillMd = fs.readFileSync(path.join(REPO_ROOT, 'SKILL.md'), 'utf8');
  const manifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'domios-app.json'), 'utf8')) as {
    slug: string;
    when: string[];
    cli: { command: string; help: string };
    skill: string;
    open_handles: string[];
    backend?: { cmd: string; args?: string[]; mount?: string; health?: string };
  };

  it('has exactly the 8 APP-AUTHORING §5 sections in exact order', () => {
    const sections = parseH2Sections(skillMd);
    expect(sections.map((s) => s.title)).toEqual(REQUIRED_SECTIONS);
  });

  it('mirrors every manifest `when` phrase (<= 16) in SKILL.md "When to use it" and validates manifest fields', () => {
    expect(manifest.slug).toBe('audio-studio');
    expect(manifest.cli).toEqual({ command: 'aus', help: 'aus --help' });
    expect(manifest.skill).toBe('audio-studio');
    expect(manifest.open_handles).toContain('open_project');
    expect(Array.isArray(manifest.when)).toBe(true);
    expect(manifest.when.length).toBeGreaterThan(0);
    expect(manifest.when.length).toBeLessThanOrEqual(16);

    // Must not bake an absolute workspace path into saved manifest backend args
    for (const arg of manifest.backend?.args ?? []) {
      expect(arg).not.toMatch(/^[A-Za-z]:\\/);
      expect(arg).not.toMatch(/^\/(?:Users|home)\//);
      expect(arg).not.toBe('--workspace');
    }

    const whenSection = parseH2Sections(skillMd).find((s) => s.title === 'When to use it');
    expect(whenSection).toBeDefined();
    for (const phrase of manifest.when) {
      expect(whenSection!.body).toContain(phrase);
    }
  });

  it('states the omission asymmetry in bold per TEXT-FORMATS §5.3', () => {
    // Must appear in bold (**...**) for both patch (unchanged) and arrangement (deleted)
    const boldBlocks = Array.from(skillMd.matchAll(/\*\*([^*]+)\*\*/g)).map((m) => m[1]);
    const hasPatchBold = boldBlocks.some(
      (b) => /patch|aus instrument apply/i.test(b) && /unchanged/i.test(b),
    );
    const hasArrangeBold = boldBlocks.some(
      (b) => /arrangement|aus arrange apply/i.test(b) && /deleted/i.test(b),
    );
    expect(hasPatchBold, 'SKILL.md must state in bold that omitted patch lines stay unchanged').toBe(true);
    expect(hasArrangeBold, 'SKILL.md must state in bold that omitted arrangement elements are deleted').toBe(true);
  });

  it('verifies every `aus <noun> [verb]` in SKILL.md exists in the CLI registry and every registered noun is documented', async () => {
    const registry = await loadCliRegistry();
    expect(registry.size).toBeGreaterThan(0);

    // 1. Every concrete invocation in SKILL.md must resolve in the CLI registry
    const invocations = extractAusInvocations(skillMd);
    expect(invocations.length).toBeGreaterThan(10);

    const mentionedNouns = new Set<string>();
    for (const inv of invocations) {
      const nounDef = registry.get(inv.noun) as { verbs?: Record<string, unknown> } | undefined;
      expect(nounDef, `SKILL.md references unknown CLI noun "${inv.noun}" in: ${inv.raw}`).toBeDefined();
      mentionedNouns.add(inv.noun);

      const verbs = nounDef!.verbs ?? {};
      const hasDefault = Object.prototype.hasOwnProperty.call(verbs, 'default');
      if (!hasDefault) {
        // Must specify a valid registered verb
        expect(inv.second, `SKILL.md invokes "${inv.raw}" without a verb for noun "${inv.noun}"`).toBeDefined();
        expect(
          Object.prototype.hasOwnProperty.call(verbs, inv.second!),
          `SKILL.md references unknown verb "${inv.noun} ${inv.second}" in: ${inv.raw}`,
        ).toBe(true);
      } else if (inv.second && inv.second !== 'default') {
        // If noun also has named verbs (e.g. arrange: show/apply, render: pin/unpin),
        // any lowercase verb-like token that is not an arg/flag should either be a valid verb or a positional arg
        const namedVerbs = Object.keys(verbs).filter((v) => v !== 'default');
        if (namedVerbs.length > 0 && /^[a-z]+$/.test(inv.second) && !['demo', 'view'].includes(inv.second)) {
          expect(
            Object.prototype.hasOwnProperty.call(verbs, inv.second),
            `SKILL.md references unknown verb "${inv.noun} ${inv.second}" in: ${inv.raw}`,
          ).toBe(true);
        }
      }
    }

    // 2. Also verify every noun & verb listed in the CLI reference table
    const cliRefSection = parseH2Sections(skillMd).find((s) => s.title === 'CLI reference');
    expect(cliRefSection).toBeDefined();
    for (const line of cliRefSection!.body.split(/\r?\n/)) {
      const m = /^\|\s*`([a-z-]+)`\s*\|\s*([^|]+)\|/.exec(line.trim());
      if (!m) continue;
      const noun = m[1];
      const verbsCell = m[2];
      const nounDef = registry.get(noun) as { verbs?: Record<string, unknown> } | undefined;
      expect(nounDef, `CLI reference table lists unknown noun "${noun}"`).toBeDefined();
      mentionedNouns.add(noun);

      const verbs = nounDef!.verbs ?? {};
      for (const vm of verbsCell.matchAll(/`([a-z-]+)`/g)) {
        const v = vm[1];
        expect(
          Object.prototype.hasOwnProperty.call(verbs, v),
          `CLI reference table lists unknown verb "${noun} ${v}"`,
        ).toBe(true);
      }
    }

    // 3. Every noun in the CLI registry must be mentioned at least once in SKILL.md
    for (const noun of registry.keys()) {
      expect(mentionedNouns.has(noun), `Registered CLI noun "${noun}" is missing from SKILL.md`).toBe(true);
    }
  });

  it('verifies docs/ARCHITECTURE-DECISIONS.md licence table covers all package.json dependencies', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const adr = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'ARCHITECTURE-DECISIONS.md'), 'utf8');
    // Extract §2 Chosen libraries table
    const section2Match = /## 2\. Chosen libraries[\s\S]*?(?=\n## 3\.)/.exec(adr);
    expect(section2Match).not.toBeNull();
    const tableText = section2Match![0];

    const allDeps = [
      ...Object.keys(pkg.dependencies ?? {}),
      ...Object.keys(pkg.devDependencies ?? {}),
    ];
    expect(allDeps.length).toBeGreaterThan(0);

    for (const dep of allDeps) {
      expect(
        tableText.includes(`\`${dep}\``),
        `Dependency "${dep}" in package.json is missing from docs/ARCHITECTURE-DECISIONS.md §2 licence table`,
      ).toBe(true);
    }
  });
});
