// Caller: CI release-queue.yml; scripts release-queue.test.mjs; skill github-release
const STALE_STATUSES = ['waiting', 'pending', 'queued', 'in_progress'];

// A newer push owns its release branch: force-cancel every older unfinished tests.yml run.
export async function cancelStaleRuns({ github, context, core }) {
  const branch = context.ref.replace(/^refs\/heads\//, '');
  const cancelled = [];
  for (const status of STALE_STATUSES) {
    const runs = await github.paginate(github.rest.actions.listWorkflowRuns, {
      ...context.repo, workflow_id: 'tests.yml', branch, status, per_page: 100,
    });
    for (const run of runs) {
      if (run.head_sha === context.sha) continue;
      const head = await github.rest.repos.getBranch({ ...context.repo, branch });
      if (head.data.commit.sha !== context.sha) {
        core.info(`A newer push superseded ${context.sha}; stopping queue cleanup`);
        return cancelled;
      }
      core.info(`Force-cancelling stale CI run ${run.id} (${run.head_sha}, ${run.status})`);
      try {
        await github.request('POST /repos/{owner}/{repo}/actions/runs/{run_id}/force-cancel', {
          ...context.repo, run_id: run.id,
        });
        cancelled.push(run.id);
      } catch (error) {
        // 409: the run finished between listing and cancel; only a run GitHub now reports completed is done.
        if (error.status !== 409) throw error;
        const current = await github.rest.actions.getWorkflowRun({ ...context.repo, run_id: run.id });
        if (current.data.status !== 'completed') throw error;
        core.info(`Stale CI run ${run.id} already completed (${current.data.conclusion}); nothing to cancel`);
      }
    }
  }
  return cancelled;
}
