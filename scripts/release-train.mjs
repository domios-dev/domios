#!/usr/bin/env node
// Caller: build.sh release-train; skill github-release
// One resumable release from the owner's word: every run re-reads git, GitHub and fleet state, executes
// only the first unfinished stage, and repeats. --dry-run prints the plan and writes nothing.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { authorizeClosure } from './check-release-closure.mjs';
import { pythonInterpreter } from './ci-runner-paths.mjs';
import { assertPublicText } from './release-public-text.mjs';
import { describeRunnerLoad, readRunnerLoad, sampleHost } from './release-runner-load.mjs';
import { REQUIRED_CHECKS, describePlan, developSyncTitle, nextVersion, planStages, releasePrBody, releasePrTitle, runVersionEnded, supersededPr } from './release-train-stages.mjs';
import { sourceRepository } from './source-repository.mjs';

const REPO = sourceRepository();
const BRANCH = 'release/next';

// npm is a .cmd shim on Windows, which spawnSync starts only through a shell; every other tool is a real executable.
const SHELL_SHIMS = new Set(['npm']);

function run(command, args, { input, allowFail = false, inherit = false, env } = {}) {
  if (process.env.RELEASE_TRAIN_TRACE === '1') console.error(`[release-train] ${command} ${args.join(' ')}`);
  const shell = process.platform === 'win32' && SHELL_SHIMS.has(command);
  const result = spawnSync(command, args, { encoding: 'utf8', input, env: env ?? process.env, windowsHide: true, shell,
    maxBuffer: 64 * 1024 * 1024, stdio: inherit ? ['ignore', 'inherit', 'inherit'] : ['pipe', 'pipe', 'pipe'] });
  if (result.error) throw result.error;
  if (result.status !== 0 && !allowFail) {
    throw new Error(`${command} ${args.join(' ')} failed (${result.status}): ${(result.stderr || '').trim().split('\n')[0]}`);
  }
  return inherit ? '' : result.stdout.trim();
}
const git = (...args) => run('git', args);
const gh = (...args) => run('gh', args);
const ghJson = (...args) => JSON.parse(gh(...args) || 'null');
const domiosJson = args => JSON.parse(run('domios', [...args, '--json'])).result;

// External GitHub state has no push channel to this process; appearance waits poll with a hard deadline.
function waitFor(read, { what, timeoutMs = 30 * 60_000, intervalMs = 30_000 }) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, intervalMs);
  }
}

function changelogSection(version, text) {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex(line => line.trim() === `## [${version}]` || line.startsWith(`## [${version}] `));
  if (start < 0) return '';
  const rest = lines.slice(start + 1);
  const end = rest.findIndex(line => /^##\s/.test(line));
  return (end < 0 ? rest : rest.slice(0, end)).join('\n').trim();
}

// Unknown (unfetched) ancestry is not divergence; the push stage fetches and decides before writing.
function diverged(remote, head) {
  if (spawnSync('git', ['cat-file', '-e', `${remote}^{commit}`]).status !== 0) return null;
  return spawnSync('git', ['merge-base', '--is-ancestor', remote, head]).status !== 0;
}

export function collect({ version: requested, dryRun, publish, keepLocal }) {
  const head = git('rev-parse', 'HEAD');
  const status = git('status', '--porcelain');
  const packageVersion = JSON.parse(git('show', 'HEAD:package.json')).version;
  const releases = ghJson('api', '--paginate', '--slurp', `repos/${REPO}/releases?per_page=100`).flat();
  const publishedVersions = releases.filter(row => !row.draft && /^v\d+\.\d+\.\d+$/.test(row.tag_name)).map(row => row.tag_name.slice(1));
  const version = requested ?? nextVersion(packageVersion, publishedVersions, reportComplete(packageVersion));
  const tag = `v${version}`;
  const state = { version, tag, publishGo: publish === true, candidate: { sha: head, version: packageVersion } };
  const release = releases.find(row => row.tag_name === tag);
  state.release = release ? { published: !release.draft, id: release.id } : null;
  state.remoteNext = run('git', ['ls-remote', 'origin', `refs/heads/${BRANCH}`]).split(/\s/)[0] || null;
  if (state.remoteNext && state.remoteNext !== head) state.remoteNextDiverged = diverged(state.remoteNext, head);
  const prs = ghJson('pr', 'list', '--repo', REPO, '--base', 'master', '--head', BRANCH, '--state', 'all', '--limit', '20',
    '--json', 'number,state,headRefOid,mergeCommit,title,body');
  const live = prs.filter(row => row.state !== 'CLOSED');
  const pr = live.find(row => row.title === releasePrTitle(version)) ?? live.find(row => row.state === 'OPEN' && row.headRefOid === head);
  if (pr) {
    state.pr = { number: pr.number, state: pr.state, headSha: pr.headRefOid, mergeSha: pr.mergeCommit?.oid ?? null, body: pr.body };
    if (pr.headRefOid !== head && pr.state === 'MERGED') state.candidate.sha = pr.headRefOid;
    const checks = JSON.parse(run('gh', ['pr', 'checks', String(pr.number), '--repo', REPO, '--required', '--json', 'name,bucket'],
      { allowFail: true }) || '[]');
    const bucket = { pass: 'success', fail: 'failure', cancel: 'cancelled', pending: 'pending', skipping: 'failure' };
    state.pr.checks = Object.fromEntries(checks.filter(row => REQUIRED_CHECKS.includes(row.name)).map(row => [row.name, bucket[row.bucket]]));
  }
  const pushRuns = ghJson('run', 'list', '--repo', REPO, '--workflow', 'tests.yml', '--branch', BRANCH, '--event', 'push',
    '--commit', state.candidate.sha, '--limit', '5', '--json', 'databaseId,status,conclusion');
  if (pushRuns[0]) state.pushRun = { id: pushRuns[0].databaseId, status: pushRuns[0].status, conclusion: pushRuns[0].conclusion };
  if (state.pr?.mergeSha) Object.assign(state, readPublication(state));
  if (!state.pr || state.pr.state !== 'MERGED') {
    git('fetch', '--no-tags', 'origin', 'master');
    state.masterContained = spawnSync('git', ['merge-base', '--is-ancestor', 'FETCH_HEAD', head]).status === 0;
    state.runners = readRunnerLoad({ repo: REPO, sample: host => sampleHost(host, { remote: !dryRun }) });
    state.preflight = { errors: preflightErrors({ status, version, head, published: publishedVersions }) };
    state.preflight.ok = state.preflight.errors.length === 0;
    state.guards = { passed: guardsPassed(head, version, packageVersion) };
  }
  if (state.verification?.ok) {
    state.develop = readDevelop(state);
    state.fleet = readFleet(version, keepLocal);
  }
  state.reportWritten = reportComplete(version);
  return state;
}

function reportComplete(version) {
  const report = reportPath(version);
  return existsSync(report) && readFileSync(report, 'utf8').startsWith(`# Release train v${version}: complete`);
}

function preflightErrors({ status, version, head, published }) {
  const errors = [];
  if (status) errors.push('working tree is not clean');
  if (published.includes(version)) errors.push(`v${version} is already published`);
  const login = run('gh', ['api', 'user', '--jq', '.login'], { allowFail: true });
  if (login !== 'rollacode') errors.push(`gh is authenticated as ${login || 'nobody'}, not the release owner`);
  const changelog = changelogSection(version, run('git', ['show', `${head}:CHANGELOG.md`], { allowFail: true }));
  if (!changelog) errors.push(`CHANGELOG.md has no ## [${version}] section for the release notes`);
  else {
    try { assertPublicText(changelog, `CHANGELOG ${version}`); } catch (error) { errors.push(error.message); }
  }
  return errors;
}

function guardReceipt(sha) {
  return path.join(git('rev-parse', '--git-common-dir'), 'release-train', 'preflight', sha);
}

// release-preflight passes once per candidate before any write; the bump commit inherits its parent's pass,
// because the bump stage runs the version and lock checks itself.
function guardsPassed(head, version, packageVersion) {
  if (existsSync(guardReceipt(head))) return true;
  if (packageVersion !== version || git('log', '-1', '--format=%s', head) !== `release: bump version to ${version}`) return false;
  return existsSync(guardReceipt(git('rev-parse', `${head}^`)));
}

function readPublication(state) {
  const out = {};
  const runs = ghJson('run', 'list', '--repo', REPO, '--workflow', 'release.yml', '--branch', 'master', '--event', 'push',
    '--commit', state.pr.mergeSha, '--limit', '5', '--json', 'databaseId,status,conclusion');
  if (runs[0]) {
    const approvals = ghJson('api', `repos/${REPO}/actions/runs/${runs[0].databaseId}/approvals`);
    out.releaseRun = { id: runs[0].databaseId, status: runs[0].status, conclusion: runs[0].conclusion,
      approved: approvals.some(row => row.state === 'approved' && row.environments.some(env => env.name === 'release-publish')) };
  }
  if (state.release?.published) out.verification = verifyRelease(state);
  const closes = [...(state.pr.body ?? '').matchAll(/^Closes #(\d+)$/gm)].map(match => Number(match[1]));
  out.issues = { closes, open: closes.filter(number => ghJson('issue', 'view', String(number), '--repo', REPO, '--json', 'state').state === 'OPEN') };
  if (out.releaseRun?.status === 'completed') {
    const jobs = ghJson('api', `repos/${REPO}/actions/runs/${out.releaseRun.id}/jobs?filter=latest&per_page=100`).jobs;
    const step = jobs.flatMap(job => job.steps ?? []).find(row => row.name === 'Close shipped public issues');
    out.issues.publicClosure = step?.conclusion ?? 'missing';
  }
  return out;
}

// Publication already verified served bytes in CI and minted the closure boundary; re-read that evidence and the public release.
export function verifyRelease({ tag, version, candidate }, read = { ghJson, fetchJson }) {
  const errors = [];
  const release = read.ghJson('api', `repos/${REPO}/releases/tags/${tag}`);
  const latest = read.ghJson('api', `repos/${REPO}/releases/latest`);
  if (release.draft || release.prerelease || release.name !== `Domios ${version}`) errors.push(`${tag} is not a public Domios ${version} release`);
  if (latest.tag_name !== tag) errors.push(`releases/latest is ${latest.tag_name}, not ${tag}`);
  const names = new Set(release.assets.map(asset => asset.name));
  for (const name of ['domios-latest.json', 'domios-latest-deb.json', 'SHA256SUMS.txt', 'issue-closure-boundary.json']) {
    if (!names.has(name)) errors.push(`${tag} lacks ${name}`);
  }
  if (!errors.length) {
    const boundary = read.fetchJson(`https://github.com/${REPO}/releases/download/${tag}/issue-closure-boundary.json`);
    try {
      authorizeClosure(boundary.manifest_verification, boundary.deb_manifest_verification, version);
      if (boundary.source_sha !== candidate.sha) errors.push('closure boundary names another source commit');
    } catch (error) { errors.push(error.message); }
    for (const name of ['domios-latest.json', 'domios-latest-deb.json']) {
      const served = read.fetchJson(`https://github.com/${REPO}/releases/download/${tag}/${name}?cb=${Date.now()}`);
      if (served.version !== version) errors.push(`served ${name} reports ${served.version}`);
    }
  }
  return { ok: errors.length === 0, errors };
}

// Develop is synced once it contains the published master merge; the sync PR is found by its title.
function readDevelop(state) {
  git('fetch', '--no-tags', 'origin', 'develop');
  const synced = spawnSync('git', ['merge-base', '--is-ancestor', state.pr.mergeSha, 'FETCH_HEAD']).status === 0;
  const prs = ghJson('pr', 'list', '--repo', REPO, '--base', 'develop', '--head', 'master', '--state', 'all', '--limit', '20',
    '--json', 'number,state,headRefOid,title').filter(row => row.title === developSyncTitle(state.version));
  const pr = ['OPEN', 'MERGED', 'CLOSED'].map(name => prs.find(row => row.state === name)).find(Boolean);
  return { synced, pr: pr ? { number: pr.number, state: pr.state, headSha: pr.headRefOid } : null };
}

function fetchJson(url) {
  return JSON.parse(run('curl', ['-fsSL', url]));
}

export function readFleet(version, keepLocal = false) {
  const fleet = [{ name: 'local', local: true, held: keepLocal, version: domiosJson(['identify']).version }];
  for (const peer of domiosJson(['mesh', 'peers']).installations.filter(row => row.online)) {
    try {
      const identity = domiosJson(['identify', '--mesh', peer.name]);
      if (identity.answered_by?.instance_name !== peer.name) throw new Error(`answered by ${identity.answered_by?.instance_name ?? 'this machine'}`);
      fleet.push({ name: peer.name, version: identity.version });
    } catch (error) {
      fleet.push({ name: peer.name, unreachable: true, reason: error.message.split('\n')[0] });
    }
  }
  return fleet.map(peer => ({ ...peer, current: peer.version === version }));
}

function reportPath(version) {
  return path.join(git('rev-parse', '--git-common-dir'), 'release-train', `v${version}.md`);
}

const ACTIONS = {
  master(state, log) {
    git('fetch', '--no-tags', 'origin', 'master');
    const result = spawnSync('git', ['merge', '--no-ff', '-m', `release: merge the published master into the ${state.tag} release line`,
      'FETCH_HEAD'], { encoding: 'utf8' });
    if (result.status !== 0) {
      spawnSync('git', ['merge', '--abort']);
      throw new Error(`master does not merge cleanly into the release line; resolve it on the release line and rerun\n${result.stdout}${result.stderr}`);
    }
    log.push(`Merged origin/master into the release line at ${git('rev-parse', 'HEAD')}`);
  },
  preflight(state, log) {
    run('bash', ['build.sh', 'release-preflight'], { inherit: true });
    const receipt = guardReceipt(state.candidate.sha);
    mkdirSync(path.dirname(receipt), { recursive: true });
    writeFileSync(receipt, `release-preflight passed for ${state.candidate.sha}\n`);
    log.push(`release-preflight passed at ${state.candidate.sha}`);
  },
  route(state, log) {
    for (const row of state.runners.filter(item => item.write)) {
      gh('variable', 'set', row.key, '--repo', REPO, '--body', JSON.stringify(row.route));
      const target = typeof row.route === 'string' ? `hosted ${row.route}` : `self-hosted ${JSON.stringify(row.route)}`;
      const why = row.status === 'unverified' ? 'load unverified' : row.status;
      log.push(`Routed ${row.key} to ${target} (${why}${row.reasons.length ? `: ${row.reasons.join('; ')}` : ''}); ` +
        `restore: gh variable set ${row.key} --body '${JSON.stringify(row.value)}'`);
      console.log(log.at(-1));
    }
  },
  bump(state) {
    // Preflight proved the tree clean, so a failed bump restores every tracked file and a rerun starts from the same state.
    try {
      const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
      pkg.version = state.version;
      writeFileSync('package.json', JSON.stringify(pkg, null, 2) + '\n');
      run('npm', ['run', 'sync:versions'], { inherit: true });
      const lock = readFileSync('src-tauri/Cargo.lock', 'utf8');
      writeFileSync('src-tauri/Cargo.lock', lock.replace(/(\[\[package\]\]\r?\nname = "(?:codeterm|codeterm-cli)"\r?\nversion = ")[^"]+"/g, `$1${state.version}"`));
      run('npm', ['run', 'check:versions'], { inherit: true });
      run('node', ['scripts/check-release-locks.mjs'], { inherit: true });
      git('add', '--update');
      git('commit', '-m', `release: bump version to ${state.version}`);
    } catch (error) {
      git('checkout', 'HEAD', '--', '.');
      throw error;
    }
  },
  push(state, log) {
    git('fetch', '--no-tags', 'origin', BRANCH);
    if (state.remoteNext && diverged(state.remoteNext, state.candidate.sha) !== false) {
      throw new Error(`origin ${BRANCH} is not an ancestor of the candidate; the owner recreates it`);
    }
    git('diff', '--check', 'HEAD~1', 'HEAD');
    const superseded = supersededPr(state);
    if (superseded) {
      gh('pr', 'close', String(superseded), '--repo', REPO, '--comment',
        `Superseded: the release train re-cuts ${state.tag} at ${state.candidate.sha} and opens a new PR after its push CI passes.`);
      log.push(`Closed release PR #${superseded} (checks not green) before pushing candidate ${state.candidate.sha}`);
    }
    git('push', 'origin', `HEAD:refs/heads/${BRANCH}`);
  },
  'push-ci'(state) {
    const id = waitFor(() => ghJson('run', 'list', '--repo', REPO, '--workflow', 'tests.yml', '--branch', BRANCH, '--event', 'push',
      '--commit', state.candidate.sha, '--limit', '1', '--json', 'databaseId')[0]?.databaseId, { what: 'the release push CI run' });
    run('gh', ['run', 'watch', String(id), '--repo', REPO, '--exit-status', '--interval', '60'], { inherit: true, allowFail: true });
  },
  pr(state) {
    git('fetch', '--no-tags', 'origin', 'master');
    const commits = git('log', '--format=%H%x00%B%x1e', `origin/master..${state.candidate.sha}`).split('\x1e').map(row => row.trim())
      .filter(Boolean).map(row => { const [sha, body] = row.split('\0'); return { sha, body, url: `https://github.com/${REPO}/commit/${sha}` }; });
    const resolved = contractJson(['resolve', '--commits-file', '{commits}', '--prs-file', '{prs}'], { commits, prs: [] });
    const closes = resolved.repository_issues.map(issue => Number(issue.reference.split('#')[1]));
    const changelog = changelogSection(state.version, readFileSync('CHANGELOG.md', 'utf8'));
    const body = assertPublicText(releasePrBody({ version: state.version, candidate: state.candidate.sha, closes, changelog }), 'Release PR body');
    contractJson(['public-text', '--body-file', '{body}'], { body });
    withFile(body, file => gh('pr', 'create', '--repo', REPO, '--base', 'master', '--head', BRANCH,
      '--title', releasePrTitle(state.version), '--body-file', file));
  },
  checks(state) {
    // gh's watch returns once the checks it can see finish, so wait until every required check has reported.
    waitFor(() => {
      const rows = JSON.parse(run('gh', ['pr', 'checks', String(state.pr.number), '--repo', REPO, '--required', '--json', 'name'],
        { allowFail: true }) || '[]');
      return REQUIRED_CHECKS.every(name => rows.some(row => row.name === name));
    }, { what: `every required check to report on PR #${state.pr.number}` });
    run('gh', ['pr', 'checks', String(state.pr.number), '--repo', REPO, '--required', '--watch', '--fail-fast', '--interval', '60'],
      { inherit: true, allowFail: true });
  },
  merge(state) {
    gh('pr', 'merge', String(state.pr.number), '--repo', REPO, '--merge', '--admin', '--match-head-commit', state.pr.headSha);
  },
  'release-run'(state) {
    waitFor(() => ghJson('run', 'list', '--repo', REPO, '--workflow', 'release.yml', '--branch', 'master', '--event', 'push',
      '--commit', state.pr.mergeSha, '--limit', '1', '--json', 'databaseId')[0], { what: 'the master push release run' });
  },
  approve(state) {
    const id = state.releaseRun.id;
    const pending = waitFor(() => ghJson('api', `repos/${REPO}/actions/runs/${id}/pending_deployments`)
      .find(row => row.environment.name === 'release-publish'), { what: 'the release-publish deployment', timeoutMs: 90 * 60_000 });
    const runRow = ghJson('api', `repos/${REPO}/actions/runs/${id}`);
    if (runRow.event !== 'push' || runRow.head_branch !== 'master' || runRow.head_sha !== state.pr.mergeSha) {
      throw new Error(`Run ${id} is not the master push of ${state.pr.mergeSha}`);
    }
    const env = { ...process.env, GH_TOKEN: run('gh', ['auth', 'token', '--user', 'rollacode']) };
    run('gh', ['api', '--method', 'POST', `repos/${REPO}/actions/runs/${id}/pending_deployments`,
      '-F', `environment_ids[]=${pending.environment.id}`, '-f', 'state=approved',
      '-f', `comment=Owner GO publish ${state.tag} (${state.candidate.sha})`], { env });
  },
  publish(state) {
    run('gh', ['run', 'watch', String(state.releaseRun.id), '--repo', REPO, '--exit-status', '--interval', '60'], { inherit: true, allowFail: true });
  },
  issues(state, log) {
    for (const number of state.issues.open) {
      gh('issue', 'close', String(number), '--repo', REPO, '--comment', `Released in ${state.tag}`);
      log.push(`Closed #${number} after verified publication`);
    }
  },
  develop(state, log) {
    let number = state.develop.pr?.state === 'OPEN' ? state.develop.pr.number : null;
    if (!number) {
      const body = assertPublicText(`Synchronizes develop with the published Domios ${state.version} ` +
        `(master merge \`${state.pr.mergeSha}\`, source \`${state.candidate.sha}\`).\n`, 'Develop sync PR body');
      const url = withFile(body, file => gh('pr', 'create', '--repo', REPO, '--base', 'develop', '--head', 'master',
        '--title', developSyncTitle(state.version), '--body-file', file));
      number = Number(url.trim().split('/').pop());
      log.push(`Opened develop sync PR #${number}`);
    }
    const head = ghJson('pr', 'view', String(number), '--repo', REPO, '--json', 'headRefOid').headRefOid;
    gh('pr', 'merge', String(number), '--repo', REPO, '--merge', '--admin', '--match-head-commit', head);
    log.push(`Merged develop sync PR #${number} at master ${head}`);
  },
  fleet(state, log) {
    const started = state.fleet.filter(row => !row.current && !row.unreachable && !row.local);
    const lost = [];
    for (const peer of started) {
      let result;
      // The install restarts the peer's daemon, which can cut its reply; its reported version decides, never a second install.
      try { result = domiosJson(['update', 'install', '--auto', '--mesh', peer.name]); } catch (error) {
        lost.push(`${peer.name}: ${error.message.split('\n')[0]}`);
        log.push(`domios update on ${peer.name} returned no answer (${lost.at(-1)}); waiting for it to report v${state.version}`);
        continue;
      }
      // The install report names only its target; readFleet below proves which machine runs the new version.
      if (result.peer !== peer.name) throw new Error(`update report for ${peer.name} names ${result.peer ?? 'no peer'}`);
      log.push(`Started domios update on ${peer.name}`);
    }
    // A peer restarts into the new version; wait for it to report back rather than starting the install again.
    if (started.length) {
      try {
        waitFor(() => readFleet(state.version).filter(row => started.some(peer => peer.name === row.name)).every(row => row.current),
          { what: `${started.map(peer => peer.name).join(', ')} to report v${state.version}`, timeoutMs: 20 * 60_000 });
      } catch (error) {
        throw new Error([error.message, ...lost].join('\n'));
      }
    }
    // The local update restarts this run's host and cuts its own reply. The train exits here; Domios reports the lost
    // command, and the resumed train's report stage writes "complete" once the local version reports the release.
    const local = state.fleet.find(row => row.local && !row.current && !row.held);
    if (local) {
      log.push(`Handed off the local domios update last (${local.version} -> ${state.version}); the resumed train confirms it`);
      writeReport(state, log, 'local update handed off');
      const result = spawnSync('domios', ['update', 'install', '--auto'], { stdio: 'inherit' });
      if (result.status !== 0) console.log(`domios update install --auto exited ${result.status}; the version this machine reports decides`);
      return 'final';
    }
  },
  report(state, log) { writeReport(state, log, 'complete'); },
};

function withFile(text, use) {
  const dir = mkdtempSync(path.join(tmpdir(), 'release-train-'));
  try {
    const file = path.join(dir, 'body.md');
    writeFileSync(file, text, 'utf8');
    return use(file);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

function contractJson(args, files) {
  const dir = mkdtempSync(path.join(tmpdir(), 'release-train-'));
  try {
    const argv = args.map(arg => {
      const name = /^\{(\w+)\}$/.exec(arg)?.[1];
      if (!name) return arg;
      const file = path.join(dir, name);
      writeFileSync(file, typeof files[name] === 'string' ? files[name] : JSON.stringify(files[name]), 'utf8');
      return file;
    });
    return JSON.parse(run(pythonInterpreter(process.platform, process.env), ['scripts/release_issue_contract.py', ...argv]));
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

function writeReport(state, log, outcome) {
  const file = reportPath(state.version);
  mkdirSync(path.dirname(file), { recursive: true });
  const fleet = (state.fleet ?? []).map(peer => `- ${peer.name}: ${peer.unreachable ? `unreachable (${peer.reason})` : `${peer.version}${peer.held ? ' (kept by --keep-local)' : ''}`}`);
  writeFileSync(file, [`# Release train ${state.tag}: ${outcome}`, '', `- Candidate: ${state.candidate.sha}`,
    `- Release PR: #${state.pr?.number}`, `- Release run: ${state.releaseRun?.id}`, '', '## Actions', '', ...log.map(row => `- ${row}`),
    '', '## Fleet', '', ...fleet, '', '## Stages', '', '```', describePlan(planStages(state)), '```', ''].join('\n'));
}

export function main(argv) {
  const dryRun = argv.includes('--dry-run');
  const publish = argv.includes('--publish');
  const keepLocal = argv.includes('--keep-local');
  const versionIndex = argv.indexOf('--version');
  const version = versionIndex >= 0 ? argv[versionIndex + 1] : undefined;
  if (version !== undefined && !/^\d+\.\d+\.\d+$/.test(version)) throw new Error('--version takes X.Y.Z');
  const log = [];
  let previous = null;
  let repeats = 0, runVersion = null;
  for (;;) {
    const state = collect({ version, dryRun, publish, keepLocal });
    if (runVersionEnded(runVersion, state.version)) { console.log(`\nv${runVersion} is published, verified and on the fleet.`); return 0; }
    runVersion ??= state.version;
    const plan = planStages(state);
    const next = plan.find(row => row.status !== 'done');
    console.log(`\nRelease train v${state.version}${dryRun ? ' (dry run: no writes)' : ''}${publish ? ' with publication GO' : ''}: ` +
      `candidate ${state.candidate.sha}, origin ${BRANCH} ${state.remoteNext ?? 'absent'}\n${describePlan(plan)}`);
    if (dryRun) {
      const routed = (state.runners ?? []).filter(row => row.status !== 'hosted');
      if (routed.length) console.log(`\nRunner load:\n${describeRunnerLoad(routed).join('\n')}`);
      return next?.status === 'blocked' ? 2 : 0;
    }
    if (!next) { console.log(`\nv${state.version} is published, verified and on the fleet.`); return 0; }
    if (next.status === 'blocked') { console.error(`\nBlocked at ${next.id}: ${next.detail}`); return 2; }
    if (next.status === 'awaiting') {
      console.log(`\nv${state.version} is ready at ${next.id}${state.pr ? ` (PR #${state.pr.number})` : ''}; ${next.detail}.`);
      return 0;
    }
    // A watcher may return before GitHub settles; anything else that leaves its stage unfinished is a defect.
    repeats = previous === next.id ? repeats + 1 : 0;
    if (repeats > (next.status === 'waiting' ? 3 : 0)) {
      throw new Error(`Stage ${next.id} made no observable progress; stopping instead of repeating it`);
    }
    if (ACTIONS[next.id](state, log) === 'final') {
      console.log(`\nv${state.version} is published and verified; the local update is handed off. After its restart, ` +
        'rerun the same command (the lost-command resume) to confirm the local version and write the report.');
      return 0;
    }
    previous = next.id;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try { process.exitCode = main(process.argv.slice(2)); } catch (error) { console.error(error.message); process.exitCode = 1; }
}
