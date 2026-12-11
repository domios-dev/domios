import assert from 'node:assert/strict';
import test from 'node:test';
import { cancelStaleRuns } from './release-queue.mjs';

const context = { ref: 'refs/heads/release/next', sha: 'b'.repeat(40), repo: { owner: 'o', repo: 'r' } };
const core = { info() {} };

function fakeGithub({ cancel, status = 'completed', head = context.sha }) {
  const stale = { id: 41, head_sha: 'a'.repeat(40), status: 'in_progress' };
  return {
    paginate: async (_, { status: listed }) => (listed === 'in_progress' ? [stale, { id: 42, head_sha: context.sha }] : []),
    rest: {
      actions: { listWorkflowRuns() {}, getWorkflowRun: async () => ({ data: { status, conclusion: 'success' } }) },
      repos: { getBranch: async () => ({ data: { commit: { sha: head } } }) },
    },
    request: async () => cancel(),
  };
}
const conflict = () => { throw Object.assign(new Error('Cannot cancel a workflow run that is completed.'), { status: 409 }); };

test('a stale run cancels; the current head is never cancelled', async () => {
  assert.deepEqual(await cancelStaleRuns({ github: fakeGithub({ cancel: () => ({}) }), context, core }), [41]);
});

test('a run that completed between listing and cancel is done, not a failure', async () => {
  assert.deepEqual(await cancelStaleRuns({ github: fakeGithub({ cancel: conflict }), context, core }), []);
});

test('a 409 for a run still running and any other API error still fail the job', async () => {
  await assert.rejects(cancelStaleRuns({ github: fakeGithub({ cancel: conflict, status: 'in_progress' }), context, core }), /Cannot cancel/);
  const serverError = () => { throw Object.assign(new Error('Server Error'), { status: 500 }); };
  await assert.rejects(cancelStaleRuns({ github: fakeGithub({ cancel: serverError }), context, core }), /Server Error/);
});

test('a newer push stops cleanup before cancelling anything', async () => {
  const github = fakeGithub({ cancel: () => assert.fail('cancelled under a newer push'), head: 'c'.repeat(40) });
  assert.deepEqual(await cancelStaleRuns({ github, context, core }), []);
});
