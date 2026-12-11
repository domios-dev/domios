#!/usr/bin/env node
import { waiverReleaseNotes } from './release-test-waiver.mjs';
import { assertPublicText } from './release-public-text.mjs';
import { sourceRepository } from './source-repository.mjs';
// Caller: CI release-manifest-validate.yml; scripts sync-release-notes.test.mjs; skill github-release

import { manualInstallNotes } from "./legacy-updater-refusal.mjs";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const DEFAULT_SOURCE = sourceRepository();

export function isPlaceholderBody(body, tag) {
  const text = body.replace(/<!-- qualification(?::.*?|\-complete) -->/g, '').trim();
  const version = tag.replace(/^v/, "");
  const exact = new Set([tag, `Domios ${tag}`, `Domios v${version}`]);
  return (
    text.length === 0 ||
    exact.has(text) ||
    /^Auto-mirrored release artifacts for Domios\b/i.test(text) ||
    /^Auto-mirrored from [\w.-]+\/[\w.-]+\b/i.test(text) ||
    /^See the assets to download this version and install\./i.test(text)
  );
}

export function canonicalGeneratedBody(tag, generated) {
  const text = generated.trim();
  if (!text) throw new Error(`GitHub generated empty release notes for ${tag}`);
  if (/^## Domios\b/.test(text)) return text;
  return `## Domios ${tag.replace(/^v/, "")}\n\n${text}`;
}

export function isGeneratedBody(body) {
  return /(^|\n)## What's Changed\s*($|\n)/.test(body);
}

// Release PR sections that record operator evidence rather than user-facing changes.
const INTERNAL_SECTION =
  /^(verification|evidence|release evidence|qualification|owner publication approval|publication approval|candidate|included lanes|lanes|test plan|checks|deferred|investigated|handoff|runner[s]?)\b/i;

function withoutInternalSections(text) {
  const kept = [];
  let skipping = false;
  for (const line of text.split(/\r?\n/)) {
    const heading = /^##\s+(.+?)\s*$/.exec(line);
    if (heading) skipping = INTERNAL_SECTION.test(heading[1]);
    if (!skipping) kept.push(line);
  }
  return kept.join("\n");
}

export function changelogNotes(tag, changelog) {
  const version = tag.replace(/^v/, "");
  const lines = changelog.split(/\r?\n/);
  const start = lines.findIndex((line) => line.trim() === `## [${version}]` || line.startsWith(`## [${version}] `));
  if (start < 0) return "";
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => /^##\s/.test(line));
  const section = (end < 0 ? rest : rest.slice(0, end)).join("\n").trim();
  return section ? `## Domios ${version}\n\n${section}` : "";
}

export function canonicalPullRequestBody(tag, pullRequestBody) {
  const cleaned = withoutInternalSections(pullRequestBody)
    .split(/\r?\n/)
    .filter((line) => !/^(Repository-Issue:|Public-Issue:|Release-Test-Waiver:|(?:Closes|Fixes|Refs)\s)/i.test(line.trim()))
    .filter((line) => !/^This release uses commit `[0-9a-f]{7,40}`\.?$/.test(line.trim()))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (!cleaned) throw new Error(`release PR for ${tag} has an empty body`);
  const heading = `## Domios ${tag.replace(/^v/, "")}`;
  return /^##\s+.+$/m.test(cleaned)
    ? cleaned.replace(/^##\s+.+$/m, heading)
    : `${heading}\n\n${cleaned}`;
}

function runGh(args, options = {}) {
  const result = spawnSync("gh", args, {
    encoding: "utf8",
    env: options.env ?? process.env,
    maxBuffer: 16 * 1024 * 1024,
    stdio: options.capture ? ["ignore", "pipe", "pipe"] : "inherit",
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const detail = options.capture ? result.stderr.trim() : `exit ${result.status}`;
    throw new Error(`gh ${args.join(" ")} failed: ${detail}`);
  }
  return options.capture ? result.stdout : "";
}

function ghJson(args, env) {
  return JSON.parse(runGh(args, { capture: true, env }));
}

// 1.19 transition mirror: the mirror repository is written with its own token.
function repoEnv(repo, mirrorRepo) {
  return repo === mirrorRepo ? { ...process.env, GH_TOKEN: process.env.MIRROR_TOKEN } : process.env;
}

function ghText(args) {
  return runGh(args, { capture: true }).trim();
}

// The by-tag endpoint never returns drafts, and publication syncs notes before un-drafting.
function release(repo, tag, env) {
  const found = ghJson(["api", "--paginate", "--slurp", `repos/${repo}/releases?per_page=100`], env)
    .flat()
    .find((item) => item.tag_name === tag);
  if (!found) throw new Error(`no release ${tag} in ${repo}`);
  return found;
}

function generate(repo, tag) {
  return ghJson([
    "api",
    "--method",
    "POST",
    `repos/${repo}/releases/generate-notes`,
    "-f",
    `tag_name=${tag}`,
  ]).body;
}

function pullRequestNotes(repo, tag) {
  const sha = ghText(["api", `repos/${repo}/commits/${tag}`, "--jq", ".sha"]);
  const pulls = ghJson([
    "api",
    `repos/${repo}/commits/${sha}/pulls`,
    "--jq",
    "[.[] | {body}]",
  ]);
  const candidate = pulls.find((pull) => (pull.body ?? "").trim().length >= 80);
  return candidate ? canonicalPullRequestBody(tag, candidate.body) : "";
}

function changelogAt(repo, tag) {
  try {
    return runGh(["api", "-H", "Accept: application/vnd.github.raw", `repos/${repo}/contents/CHANGELOG.md?ref=${tag}`], { capture: true });
  } catch (error) {
    if (/HTTP 404|Not Found/i.test(error.message)) return "";
    throw error;
  }
}

function writeBoth(sourceRepo, mirrorRepo, tag, body) {
  const dir = mkdtempSync(join(tmpdir(), "codeterm-release-notes-"));
  const file = join(dir, "notes.md");
  try {
    writeFileSync(file, `${body.trim()}\n`, "utf8");
    for (const repo of [sourceRepo, mirrorRepo].filter(Boolean)) {
      const env = repoEnv(repo, mirrorRepo);
      release(repo, tag, env);
      runGh(["release", "edit", tag, "--repo", repo, "--notes-file", file], { env });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function chooseCanonicalBody(tag, sourceBody, replacementBody) {
  const replace = isPlaceholderBody(sourceBody, tag) || isGeneratedBody(sourceBody);
  const body = replace ? replacementBody.trim() : sourceBody.trim();
  if (isPlaceholderBody(body, tag) || body.length < 80) {
    throw new Error(`release notes for ${tag} are still not meaningful`);
  }
  assertPublicText(body, `release notes for ${tag}`);
  return tag === "v1.15.2" && !body.includes("### Move from CodeTerm 1.15.1") ? `${body}\n\n${manualInstallNotes}` : body;
}

function prepareTag(sourceRepo, mirrorRepo, tag) {
  const source = release(sourceRepo, tag);
  if (mirrorRepo) release(mirrorRepo, tag, repoEnv(mirrorRepo, mirrorRepo));
  const existing = source.body ?? "";
  let replacement = "";
  if (isPlaceholderBody(existing, tag) || isGeneratedBody(existing)) {
    replacement = changelogNotes(tag, changelogAt(sourceRepo, tag)) || pullRequestNotes(sourceRepo, tag);
    if (!replacement) replacement = canonicalGeneratedBody(tag, generate(sourceRepo, tag));
  }
  const marker = existing.match(/<!-- qualification(?::.*?|\-complete) -->/g)?.join('\n');
  const canonical = chooseCanonicalBody(tag, existing.replace(/<!-- qualification(?::.*?|\-complete) -->/g, ''), replacement);
  const body = marker ? `${canonical}\n\n${marker}` : canonical;
  const waiver = process.env.RELEASE_TEST_WAIVER ? JSON.parse(process.env.RELEASE_TEST_WAIVER) : undefined;
  return { tag, body: waiverReleaseNotes(body, waiver) };
}

function publishedTags(repo, count) {
  const releases = ghJson(["api", `repos/${repo}/releases?per_page=${Math.max(count, 30)}`]);
  return releases.filter((item) => !item.draft && item.published_at).slice(0, count).map((item) => item.tag_name);
}

function parseArgs(argv) {
  const options = { sourceRepo: DEFAULT_SOURCE, mirrorRepo: null };
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (value === "--tag") options.tag = argv[++index];
    else if (value === "--backfill") options.backfill = Number(argv[++index]);
    else if (value === "--source-repo") options.sourceRepo = argv[++index];
    else if (value === "--mirror-repo") options.mirrorRepo = argv[++index];
    else throw new Error(`unknown argument: ${value}`);
  }
  if (Boolean(options.tag) === Boolean(options.backfill)) {
    throw new Error("pass exactly one of --tag TAG or --backfill COUNT");
  }
  if (options.backfill && (!Number.isInteger(options.backfill) || options.backfill < 1)) {
    throw new Error("--backfill must be a positive integer");
  }
  return options;
}

export function main(argv) {
  const options = parseArgs(argv);
  const tags = options.tag ? [options.tag] : publishedTags(options.sourceRepo, options.backfill);
  if (tags.length !== (options.backfill ?? 1)) {
    throw new Error(`expected ${options.backfill} published releases, found ${tags.length}`);
  }
  const updates = tags.map((tag) => prepareTag(options.sourceRepo, options.mirrorRepo, tag));
  for (const { tag, body } of updates) {
    writeBoth(options.sourceRepo, options.mirrorRepo, tag, body);
    process.stdout.write(`${tag}: ${body.length} characters synced to both releases\n`);
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
