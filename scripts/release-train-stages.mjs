// Caller: scripts release-train.mjs; scripts release-train.test.mjs; skill github-release
// Pure release-train decisions: every stage is judged from observed git/GitHub/fleet state alone, so a
// rerun after any failure resumes at the first unfinished stage and never repeats a published step.

export const REQUIRED_CHECKS = ['Release qualification', 'PR result'];

const merged = s => s.pr?.state === 'MERGED';
const published = s => s.release?.published === true;
const pastPush = s => merged(s) || (s.pr && s.pr.headSha === s.candidate?.sha) || s.remoteNext === s.candidate?.sha;

function checksState(pr) {
  const rows = REQUIRED_CHECKS.map(name => pr?.checks?.[name] ?? 'missing');
  if (rows.every(state => state === 'success')) return 'success';
  if (rows.some(state => ['failure', 'cancelled', 'timed_out', 'action_required'].includes(state))) return 'failure';
  return 'pending';
}

// An open release PR left at an older candidate whose checks are not green: the push retires it so its checks never
// run against a head whose push CI has not passed. A green one is never edited.
const stalePr = s => s.pr?.state === 'OPEN' && s.pr.headSha !== s.candidate?.sha && s.remoteNext !== s.candidate?.sha;
export function supersededPr(s) {
  return stalePr(s) && checksState(s.pr) !== 'success' ? s.pr.number : null;
}

// Each stage: done(state) proves completion from state; blocked(state) names a refusal needing a fix, not a retry.
export const STAGES = [
  // master requires the release PR to be up to date; the previous release's merge commit lives only on master.
  { id: 'master', title: 'Merge the published master into the release line so the release PR is up to date',
    done: s => merged(s) || s.masterContained !== false },
  { id: 'preflight', title: 'Preflight: clean tree, versions, credentials, runner load, release-preflight guards',
    done: s => pastPush(s) || published(s) || (s.preflight?.ok === true && s.guards?.passed === true),
    blocked: s => s.preflight?.errors?.length ? s.preflight.errors.join('; ') : null },
  { id: 'route', title: 'Route release selectors: self-hosted when the runner can take the job, hosted otherwise',
    writes: 'repository variables',
    done: s => pastPush(s) || !(s.runners ?? []).some(row => row.write) },
  { id: 'bump', title: 'Version bump and sync, committed on the release line',
    done: s => pastPush(s) || s.candidate?.version === s.version },
  { id: 'push', title: 'Fast-forward release/next to the candidate', published: true,
    done: s => pastPush(s),
    blocked: s => s.remoteNextDiverged ? 'release/next is not an ancestor of the candidate; the owner recreates it'
      : stalePr(s) && checksState(s.pr) === 'success'
        ? `PR #${s.pr.number} is green at another head; a green release PR is never edited, so the owner decides` : null },
  { id: 'push-ci', title: 'Wait for the exact-SHA release push CI', wait: true,
    done: s => merged(s) || (s.pushRun?.status === 'completed' && s.pushRun.conclusion === 'success'),
    blocked: s => s.pushRun?.status === 'completed' && s.pushRun.conclusion !== 'success'
      ? `push CI run ${s.pushRun.id} concluded ${s.pushRun.conclusion}` : null },
  { id: 'pr', title: 'Open the release PR into master with its complete body', published: true,
    done: s => merged(s) || (s.pr?.state === 'OPEN' && s.pr.headSha === s.candidate?.sha),
    blocked: s => s.pr?.state === 'OPEN' && s.pr.headSha !== s.candidate?.sha ? `PR #${s.pr.number} carries another head` : null },
  { id: 'checks', title: 'Wait for required checks without editing the PR', wait: true,
    done: s => merged(s) || checksState(s.pr) === 'success',
    blocked: s => checksState(s.pr) === 'failure' ? `PR #${s.pr.number} required checks failed` : null },
  { id: 'merge', title: 'Merge with a merge commit through the documented path', published: true, ownerGo: true,
    done: s => merged(s) },
  { id: 'release-run', title: 'Find the master push release run', wait: true,
    done: s => published(s) || Boolean(s.releaseRun) },
  { id: 'approve', title: 'Approve the single release-publish deployment', published: true, ownerGo: true,
    done: s => published(s) || s.releaseRun?.approved === true || s.releaseRun?.status === 'completed' },
  { id: 'publish', title: 'Wait for publication to finish', wait: true,
    done: s => s.releaseRun?.status === 'completed' && s.releaseRun.conclusion === 'success' ||
      (published(s) && !s.releaseRun),
    blocked: s => s.releaseRun?.status === 'completed' && s.releaseRun.conclusion !== 'success'
      ? `release run ${s.releaseRun.id} concluded ${s.releaseRun.conclusion}; rerun only its failed jobs after a proven environmental cause` : null },
  { id: 'verify', title: 'Verify served assets, updater manifests and closure boundary',
    done: s => s.verification?.ok === true,
    blocked: s => s.verification?.errors?.length ? s.verification.errors.join('; ') : null },
  { id: 'issues', title: 'Confirm fixed issues closed', writes: 'issue closure',
    done: s => s.issues?.open?.length === 0 && s.issues.publicClosure !== 'failure',
    blocked: s => s.issues?.publicClosure === 'failure' ? 'public issue closure step failed in the release run' : null },
  { id: 'develop', title: 'Sync develop with the published master through an admin merge PR', published: true, ownerGo: true,
    done: s => s.develop?.synced === true,
    blocked: s => s.develop?.pr?.state === 'CLOSED' ? `develop sync PR #${s.develop.pr.number} was closed unmerged` : null },
  { id: 'fleet', title: 'Update every reachable mesh peer with domios update', writes: 'peer installs',
    done: s => Array.isArray(s.fleet) && s.fleet.every(peer => peer.version === s.version || peer.unreachable || peer.held),
    blocked: s => s.fleet?.find(peer => peer.error)?.error ?? null },
  { id: 'report', title: 'Write the final release report',
    done: s => s.reportWritten === true },
];

export function planStages(state) {
  let next = null;
  return STAGES.map(stage => {
    const done = stage.done(state);
    let status = 'done';
    let detail = null;
    if (!done) {
      if (next) status = 'pending';
      else {
        next = stage.id;
        detail = stage.blocked?.(state) ?? null;
        status = detail ? 'blocked' : stage.wait ? 'waiting' : 'next';
        // Everything up to a green release PR runs on release GO; merging and approving need the owner's publication word.
        if (status === 'next' && stage.ownerGo && state.publishGo !== true) {
          status = 'awaiting';
          detail = 'owner publication GO: rerun with --publish on the owner\'s word';
        }
      }
    }
    return { id: stage.id, title: stage.title, status, detail, published: Boolean(stage.published), writes: stage.writes ?? null };
  });
}

export function nextStage(state) {
  return planStages(state).find(row => row.status !== 'done') ?? null;
}

// One run serves one version: the publication GO it carries never extends to the next patch.
export function runVersionEnded(runVersion, version) {
  return Boolean(runVersion) && version !== runVersion;
}

// A published version whose train has not written its complete report still owns verify, develop and fleet.
export function nextVersion(packageVersion, publishedVersions, trainComplete = true) {
  if (!/^\d+\.\d+\.\d+$/.test(packageVersion)) throw new Error(`Invalid package version ${packageVersion}`);
  if (!publishedVersions.includes(packageVersion) || !trainComplete) return packageVersion;
  const [major, minor, patch] = packageVersion.split('.').map(Number);
  return `${major}.${minor}.${patch + 1}`;
}

export function releasePrTitle(version) {
  return `release: publish Domios ${version} [domios-full-release]`;
}

// The PR body is public text: English only, issue metadata as generated closing lines, no operator chat.
export function releasePrBody({ version, candidate, closes, changelog }) {
  const lines = [`## Domios ${version}`, '', changelog.trim() || `Release ${version}.`, '',
    '## Candidate', '', `This release uses commit \`${candidate}\`.`, ''];
  if (closes.length) lines.push(...closes.map(number => `Closes #${number}`), '');
  return lines.join('\n');
}

export function developSyncTitle(version) {
  return `release: sync develop with the published Domios ${version}`;
}

export function describePlan(rows) {
  return rows.map(row => {
    const flags = [row.published ? 'published step' : null, row.writes ? `writes ${row.writes}` : null].filter(Boolean);
    return `${row.status.padEnd(8)} ${row.id.padEnd(12)} ${row.title}${flags.length ? ` [${flags.join(', ')}]` : ''}` +
      (row.detail ? `\n         -> ${row.detail}` : '');
  }).join('\n');
}
