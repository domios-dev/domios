import assert from 'node:assert/strict';
import test from 'node:test';
import { describePlan, nextStage, nextVersion, planStages, releasePrBody, runVersionEnded, STAGES, supersededPr } from './release-train-stages.mjs';
import { verifyRelease } from './release-train.mjs';

const candidate = 'c'.repeat(40);
const mergeSha = 'd'.repeat(40);
const green = { 'Release qualification': 'success', 'PR result': 'success' };
const hosted = [{ key: 'CI_WINDOWS_RUNNER', status: 'hosted' }];

// Snapshots of what collect() reads from git, GitHub and the fleet at each point of a release.
const fresh = { version: '1.24.3', publishGo: true, candidate: { sha: 'b'.repeat(40), version: '1.24.2' }, remoteNext: 'a'.repeat(40),
  runners: hosted, preflight: { ok: true, errors: [] }, guards: { passed: true }, release: null };
const bumped = { ...fresh, candidate: { sha: candidate, version: '1.24.3' } };
const pushed = { ...bumped, remoteNext: candidate, pushRun: { id: 1, status: 'in_progress', conclusion: null } };
const pushGreen = { ...pushed, pushRun: { id: 1, status: 'completed', conclusion: 'success' } };
const prOpen = { ...pushGreen, pr: { number: 812, state: 'OPEN', headSha: candidate, checks: { 'PR result': 'pending' } } };
const prGreen = { ...prOpen, pr: { ...prOpen.pr, checks: green } };
// After the merge the local tree and runners no longer matter: collect() skips them.
const merged = { ...prGreen, preflight: undefined, runners: undefined, pr: { ...prGreen.pr, state: 'MERGED', mergeSha } };
const running = { ...merged, releaseRun: { id: 9, status: 'waiting', conclusion: null, approved: false } };
const approved = { ...running, releaseRun: { ...running.releaseRun, status: 'in_progress', approved: true } };
const published = { ...approved, releaseRun: { id: 9, status: 'completed', conclusion: 'success', approved: true },
  release: { published: true }, verification: { ok: true, errors: [] }, issues: { closes: [788], open: [], publicClosure: 'success' },
  develop: { synced: false, pr: null } };
const developOpen = { ...published, develop: { synced: false, pr: { number: 813, state: 'OPEN', headSha: mergeSha } } };
const developSynced = { ...published, develop: { synced: true, pr: { number: 813, state: 'MERGED', headSha: mergeSha } } };
const fleetPartial = { ...developSynced, fleet: [{ name: 'local', version: '1.24.2' }, { name: 'air', version: '1.24.3' },
  { name: 'eight', unreachable: true }] };
const fleetDone = { ...fleetPartial, fleet: fleetPartial.fleet.map(peer => (peer.unreachable ? peer : { ...peer, version: '1.24.3' })) };

test('resume picks the first unfinished stage from observed state alone', () => {
  for (const [state, id, status] of [
    [fresh, 'bump', 'next'], [bumped, 'push', 'next'], [pushed, 'push-ci', 'waiting'], [pushGreen, 'pr', 'next'],
    [prOpen, 'checks', 'waiting'], [prGreen, 'merge', 'next'], [merged, 'release-run', 'waiting'],
    [running, 'approve', 'next'], [approved, 'publish', 'waiting'], [published, 'develop', 'next'],
    [developOpen, 'develop', 'next'], [developSynced, 'fleet', 'next'],
    [fleetPartial, 'fleet', 'next'], [fleetDone, 'report', 'next'],
  ]) {
    assert.deepEqual([nextStage(state).id, nextStage(state).status], [id, status], `${id} from ${JSON.stringify(state).slice(0, 80)}`);
  }
  assert.equal(nextStage({ ...fleetDone, reportWritten: true }), null);
  const keptLocal = fleetDone.fleet.map(peer => (peer.name === 'local' ? { ...peer, version: '1.24.2', held: true } : peer));
  assert.equal(nextStage({ ...fleetDone, fleet: keptLocal }).id, 'report');
});

test('a release line missing the published master merges it first, even after a push, but never after the merge', () => {
  for (const state of [fresh, pushGreen, prOpen]) {
    assert.equal(nextStage({ ...state, masterContained: false }).id, 'master');
  }
  assert.equal(nextStage({ ...merged, masterContained: false }).id, 'release-run');
  assert.equal(nextStage({ ...pushGreen, masterContained: true }).id, 'pr');
});

test('a published step whose GitHub evidence exists is never offered again', () => {
  const published = STAGES.filter(stage => stage.published).map(stage => stage.id);
  assert.deepEqual(published, ['push', 'pr', 'merge', 'approve', 'develop']);
  const after = { push: pushed, pr: prOpen, merge: merged, approve: approved, develop: developSynced };
  for (const id of published) {
    const plan = planStages(after[id]);
    assert.equal(plan.find(row => row.id === id).status, 'done', id);
    // Every earlier stage is done too, so a rerun can only continue forward.
    const index = plan.findIndex(row => row.id === id);
    assert.ok(plan.slice(0, index).every(row => row.status === 'done'), id);
  }
  // A dirty tree or a later loaded runner after the push cannot drag the train back to preflight or routing.
  const lateNoise = { ...prOpen, preflight: { ok: false, errors: ['working tree is not clean'] },
    runners: [{ key: 'CI_WINDOWS_RUNNER', status: 'loaded' }] };
  assert.equal(nextStage(lateNoise).id, 'checks');
});

test('without publication GO the train stops at a green release PR and never merges or approves', () => {
  const noGo = state => ({ ...state, publishGo: false });
  assert.deepEqual([nextStage(noGo(prOpen)).id, nextStage(noGo(prOpen)).status], ['checks', 'waiting']);
  for (const [state, id] of [[prGreen, 'merge'], [running, 'approve']]) {
    const next = nextStage(noGo(state));
    assert.deepEqual([next.id, next.status], [id, 'awaiting']);
    assert.match(next.detail, /--publish/);
  }
  assert.equal(nextStage(noGo(approved)).id, 'publish');
  assert.deepEqual([nextStage(noGo(published)).id, nextStage(noGo(published)).status], ['develop', 'awaiting']);
});

test('develop sync follows verified publication and refuses a sync PR closed unmerged', () => {
  const unverified = { ...published, verification: { ok: false, errors: ['served domios-latest.json reports 1.24.2'] } };
  assert.equal(nextStage(unverified).id, 'verify');
  const closed = { ...published, develop: { synced: false, pr: { number: 813, state: 'CLOSED', headSha: mergeSha } } };
  assert.deepEqual([nextStage(closed).id, nextStage(closed).status], ['develop', 'blocked']);
  assert.match(nextStage(closed).detail, /#813 was closed unmerged/);
});

test('release-preflight guards pass before any repository variable write or bump commit', () => {
  const unguarded = { ...fresh, guards: { passed: false }, runners: [{ key: 'RELEASE_WINDOWS_X64_RUNNER', status: 'loaded', write: true }] };
  const plan = planStages(unguarded);
  assert.deepEqual([nextStage(unguarded).id, plan.find(row => row.id === 'preflight').status], ['preflight', 'next']);
  for (const id of ['route', 'bump', 'push']) assert.equal(plan.find(row => row.id === id).status, 'pending', id);
  // Preflight refusals still win over running the guards.
  assert.equal(nextStage({ ...unguarded, preflight: { ok: false, errors: ['working tree is not clean'] } }).status, 'blocked');
  // Once guarded, the train goes on to routing; a pushed candidate never reruns them.
  assert.equal(nextStage({ ...unguarded, guards: { passed: true } }).id, 'route');
  assert.equal(nextStage({ ...pushed, guards: { passed: false } }).id, 'push-ci');
});

test('refusals block with their reason instead of retrying', () => {
  for (const [state, id, reason] of [
    [{ ...fresh, preflight: { ok: false, errors: ['working tree is not clean'] } }, 'preflight', /not clean/],
    [{ ...bumped, remoteNextDiverged: true }, 'push', /owner recreates it/],
    [{ ...pushed, pushRun: { id: 1, status: 'completed', conclusion: 'failure' } }, 'push-ci', /concluded failure/],
    [{ ...prOpen, pr: { ...prOpen.pr, checks: { ...green, 'PR result': 'failure' } } }, 'checks', /required checks failed/],
    [{ ...approved, releaseRun: { ...approved.releaseRun, status: 'completed', conclusion: 'failure' } }, 'publish', /failed jobs/],
    [{ ...published, verification: { ok: false, errors: ['served domios-latest.json reports 1.24.2'] } }, 'verify', /reports 1\.24\.2/],
  ]) {
    const row = nextStage(state);
    assert.equal(row.id, id);
    assert.equal(row.status, 'blocked');
    assert.match(row.detail, reason);
  }
});

test('selectors whose variable differs from their route are written before anything is pushed', () => {
  assert.equal(nextStage({ ...fresh, runners: [{ key: 'RELEASE_WINDOWS_X64_RUNNER', status: 'loaded', write: true }] }).id, 'route');
  // An unverified but idle self-hosted runner already selected, or a loaded one already routed hosted, needs no write.
  const settled = [{ key: 'RELEASE_WINDOWS_X64_RUNNER', status: 'unverified', write: false },
    { key: 'RELEASE_MACOS_ARM64_RUNNER', status: 'loaded', write: false }];
  assert.equal(nextStage({ ...fresh, runners: settled }).id, 'bump');
  assert.match(describePlan(planStages(fresh)), /route +Route release selectors: .*\[writes repository variables\]/);
});

test('a re-cut retires a failed release PR at the old head before pushing, but never a green one', () => {
  const recut = { ...pushGreen, candidate: { sha: 'e'.repeat(40), version: '1.24.3' }, pushRun: undefined,
    pr: { number: 812, state: 'OPEN', headSha: candidate, checks: { ...green, 'Release qualification': 'failure' } } };
  assert.equal(nextStage(recut).id, 'push');
  assert.equal(nextStage(recut).status, 'next');
  assert.equal(supersededPr(recut), 812);
  assert.equal(supersededPr({ ...recut, remoteNext: recut.candidate.sha }), null);
  assert.equal(supersededPr(prOpen), null);
  const greenStale = { ...recut, pr: { ...recut.pr, checks: green } };
  assert.equal(supersededPr(greenStale), null);
  assert.equal(nextStage(greenStale).status, 'blocked');
  assert.match(nextStage(greenStale).detail, /never edited/);
});

test('the version defaults to package.json unless it is already published', () => {
  assert.equal(nextVersion('1.24.3', ['1.24.2']), '1.24.3');
  assert.equal(nextVersion('1.24.2', ['1.24.2']), '1.24.3');
  // Publication alone does not end a train: verify, develop and fleet still belong to the published version.
  assert.equal(nextVersion('1.24.3', ['1.24.3'], false), '1.24.3');
  assert.equal(nextVersion('1.24.3', ['1.24.3'], true), '1.24.4');
});

test('a run that completes its version stops instead of starting the next one under the same GO', () => {
  assert.equal(runVersionEnded(null, '1.24.3'), false);
  assert.equal(runVersionEnded('1.24.3', '1.24.3'), false);
  assert.equal(runVersionEnded('1.24.3', '1.24.4'), true);
});

test('the generated PR body carries closing lines once and no operator chat', () => {
  const body = releasePrBody({ version: '1.24.3', candidate, closes: [788, 790], changelog: '### Fixed\n\n- Release train.' });
  assert.match(body, /^## Domios 1\.24\.3\n\n### Fixed/);
  assert.deepEqual(body.match(/^Closes #\d+$/gm), ['Closes #788', 'Closes #790']);
});

test('verification reuses the publication closure evidence and refuses a stale served manifest', () => {
  const record = (deb) => ({ verified: true, version: '1.24.3', cache_busted: true, failures: [], mode: 'qualified_metadata',
    platforms: deb ? ['linux-x86_64', 'linux-aarch64'] : ['darwin-aarch64', 'darwin-x86_64', 'windows-x86_64', 'windows-aarch64', 'linux-x86_64', 'linux-aarch64'],
    manifest: `https://github.com/domios-dev/domios/releases/download/v1.24.3/domios-latest${deb ? '-deb' : ''}.json?cb=1`,
    qualification: { source_sha: candidate, run_id: '5' } });
  const assets = ['domios-latest.json', 'domios-latest-deb.json', 'SHA256SUMS.txt', 'issue-closure-boundary.json'].map(name => ({ name }));
  const reads = served => ({
    ghJson: (_, route) => (route.endsWith('/latest') ? { tag_name: 'v1.24.3' }
      : { draft: false, prerelease: false, name: 'Domios 1.24.3', assets }),
    fetchJson: url => (url.endsWith('issue-closure-boundary.json')
      ? { source_sha: candidate, manifest_verification: record(false), deb_manifest_verification: record(true) } : { version: served }),
  });
  const state = { tag: 'v1.24.3', version: '1.24.3', candidate: { sha: candidate } };
  assert.deepEqual(verifyRelease(state, reads('1.24.3')), { ok: true, errors: [] });
  assert.deepEqual(verifyRelease(state, reads('1.24.2')).errors,
    ['served domios-latest.json reports 1.24.2', 'served domios-latest-deb.json reports 1.24.2']);
  assert.match(verifyRelease({ ...state, candidate: { sha: mergeSha } }, reads('1.24.3')).errors[0], /another source commit/);
});
