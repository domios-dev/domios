import { COMPOSITING_OP_NAMES } from './common.mjs';
import { printTimelineFormat } from './printer.mjs';
import { planTimelineFormatApply } from './planner.mjs';

export async function applyTimelineFormat({
  projectStore,
  sseHub,
  configStore = null,
  slug,
  tf,
  expectRevision = undefined,
  dryRun = false,
  allowOutside = false,
  range = undefined,
  actor = { kind: 'agent' },
  applyOpsBatch,
}) {
  const project = await projectStore.getProject(slug);
  let studioConfig = null;
  if (configStore) {
    try {
      studioConfig = await configStore.getConfig();
    } catch {
      studioConfig = null;
    }
  }

  const plan = planTimelineFormatApply(project, tf, {
    expectRevision,
    allowOutside,
    range,
    actor,
    studioConfig,
  });

  const effectiveRange = range || plan.window || undefined;
  const hasCompositingOps = plan.ops.some((o) => COMPOSITING_OP_NAMES.has(o.op));
  const previewDetail = hasCompositingOps ? 'full' : 'cut';
  const previewBudget = hasCompositingOps ? { maxLines: 0, maxChars: 0 } : {};
  const beforeTf = printTimelineFormat(project, {
    detail: previewDetail,
    range: effectiveRange,
    studioConfig,
    ...previewBudget,
  }).text;

  if (!plan.ok) {
    const primary = plan.refusals[0];
    return {
      ok: false,
      status: primary?.status || 400,
      code: primary?.code || primary?.rule || 'tf_refused',
      rule: primary?.rule || 'tf_refused',
      message: primary?.message || 'Timeline Format apply refused.',
      refusals: plan.refusals,
      ops: [],
      revision: project.metadata.revision,
      dryRun: Boolean(dryRun),
      beforeTf,
    };
  }

  // Exact no-op round trip: 0 ops -> do NOT touch project.json or bump revision!
  if (plan.ops.length === 0) {
    return {
      ok: true,
      status: 200,
      dryRun: Boolean(dryRun),
      noOp: true,
      ops: [],
      refusals: [],
      revision: project.metadata.revision,
      beforeTf,
      afterTf: beforeTf,
    };
  }

  // Execute via existing atomic applyOpsBatch (including dryRun clone support!)
  const batchRes = await applyOpsBatch({
    projectStore,
    sseHub,
    configStore,
    slug,
    rawBody: {
      expectedRevision: project.metadata.revision,
      actor,
      dryRun: Boolean(dryRun),
      ops: plan.ops,
    },
  });

  if (dryRun) {
    if (batchRes.ok === false || (batchRes.refusals && batchRes.refusals.length > 0)) {
      const firstRef = batchRes.refusals?.[0];
      return {
        ok: false,
        status: firstRef?.status || 409,
        code: firstRef?.code || 'refused',
        rule: firstRef?.code || 'refused',
        message: firstRef?.message || 'Dry-run refused.',
        refusals: batchRes.refusals || [],
        ops: plan.ops,
        revision: project.metadata.revision,
        dryRun: true,
        beforeTf,
      };
    }
    const afterTf = batchRes.project
      ? printTimelineFormat(batchRes.project, {
          detail: previewDetail,
          range: effectiveRange,
          studioConfig,
          ...previewBudget,
        }).text
      : beforeTf;
    return {
      ok: true,
      status: 200,
      dryRun: true,
      noOp: false,
      ops: plan.ops,
      refusals: [],
      revision: project.metadata.revision,
      diff: batchRes.diff,
      beforeTf,
      afterTf,
    };
  }

  const updatedProject = batchRes.project || (await projectStore.getProject(slug));
  const afterTf = printTimelineFormat(updatedProject, {
    detail: previewDetail,
    range: effectiveRange,
    studioConfig,
    ...previewBudget,
  }).text;

  return {
    ok: true,
    status: 200,
    dryRun: false,
    noOp: false,
    ops: plan.ops,
    refusals: [],
    revision: updatedProject.metadata.revision,
    diff: batchRes.diff,
    entry: batchRes.entry,
    beforeTf,
    afterTf,
  };
}
