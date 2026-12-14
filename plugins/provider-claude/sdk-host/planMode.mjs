export const FULL_ACCESS = "bypassPermissions";
/** No mode is sent, so Claude starts in the one the person's own settings name. */
export const OWN_MODE = "cli-default";
const PLAN = "plan";
const PLAN_QUESTION_ID = "plan";
const MAX_PLAN_CHARS = 100_000;
const MAX_REMARK_CHARS = 20_000;

const GO_ON = "Go on";
const GO_ON_ACCEPT_EDITS = "Go on and accept edits";
const KEEP_PLANNING = "Keep planning";

const GO_ON_DETAIL = Object.freeze({
  default: "Start the work and ask before each change",
  acceptEdits: "Start the work; edits are accepted, other actions still ask",
  auto: "Start the work in Auto mode, as before the plan",
  bypassPermissions: "Start the work with Full access, as before the plan",
});

export function isPlanApproval(toolName) {
  return toolName === "ExitPlanMode";
}

function modeAfterPlan(session) {
  const mode = session?.permissionMode === PLAN ? session.modeBeforePlan : session?.permissionMode;
  return Object.hasOwn(GO_ON_DETAIL, mode ?? "") ? mode : "default";
}

/** Planning keeps the right to return to Full access, because the process must be started with it. */
export function grantsFullAccess(session, mode) {
  return mode === "bypassPermissions" || (mode === PLAN && modeAfterPlan(session) === "bypassPermissions");
}

/** The mode a Claude message names; newer versions say "manual" for the default one. */
export function reportedMode(mode) {
  const name = typeof mode === "string" ? mode.trim() : "";
  return name === "manual" ? "default" : name || null;
}

/** Claude may report a mode at any time and can take Full access away, but only the person can give it. */
export function followMode(reported, session, { onObservedRuntimeState, onUnchosenFullAccess, isChangingSettings, onSessionUpdated }) {
  const mode = reportedMode(reported);
  if (!session || !mode || isChangingSettings?.()) return;
  if (session.permissionMode === OWN_MODE) {
    if (session.awaitsLaunchMode) return;
    setSessionMode(session, "default");
  }
  if (mode === FULL_ACCESS && session.permissionMode !== FULL_ACCESS) {
    onUnchosenFullAccess?.();
    return;
  }
  onObservedRuntimeState?.({ permissionMode: mode });
  if (mode === session.permissionMode) return;
  setSessionMode(session, mode);
  onSessionUpdated?.();
}

/**
 * Called for every new process. Only the first process of a chat opened without a mode starts with the
 * person's own Claude settings; any other one that would still have no mode asks before each change.
 */
export function prepareLaunchMode(session, fingerprint, ownerTurn) {
  if (session.permissionMode !== OWN_MODE) return;
  session.awaitsLaunchMode = ownerTurn && session.awaitsLaunchMode === undefined;
  if (session.awaitsLaunchMode) return;
  setSessionMode(session, "default");
  Object.assign(fingerprint, modeOf(session));
}

/**
 * The first `init` of such a process names the mode of the person's settings, Full access included.
 * Returns true when Claude did not keep the Full access it was started with.
 */
export function followInit(reported, session, ctx) {
  const mode = reportedMode(reported);
  const first = session?.permissionMode === OWN_MODE && session.awaitsLaunchMode === true;
  if (session) session.awaitsLaunchMode = false;
  if (first && mode) {
    setSessionMode(session, mode);
    ctx.onLaunchMode?.(modeOf(session));
    return false;
  }
  const hadFullAccess = session?.permissionMode === FULL_ACCESS;
  followMode(reported, session, ctx);
  return hadFullAccess && session.permissionMode !== FULL_ACCESS;
}

const modeOf = ({ permissionMode, allowDangerouslySkipPermissions }) => ({ permissionMode, allowDangerouslySkipPermissions });

/** The one place that changes a session's mode, so the mode before planning is always known. */
export function setSessionMode(session, mode) {
  const fullAccess = grantsFullAccess(session, mode);
  if (mode === PLAN && session.permissionMode !== PLAN) session.modeBeforePlan = session.permissionMode;
  session.permissionMode = mode;
  session.nextMode = null;
  session.allowDangerouslySkipPermissions = fullAccess;
}

/** An approved plan changes the mode inside the running process; everything that shows or compares it follows at once. */
export function adoptMode(mode, session, liveQuery, onChanged) {
  if (!session) return;
  setSessionMode(session, mode);
  liveQuery?.noteObservedState({ permissionMode: mode });
  onChanged();
}

export function buildPlanApprovalRequest({ threadId, turnId, requestId, input, toolUseID, session }) {
  const plan = typeof input?.plan === "string" ? input.plan.trim() : "";
  const file = typeof input?.planFilePath === "string" ? input.planFilePath.trim() : "";
  const next = modeAfterPlan(session);
  const markdown = plan.length > MAX_PLAN_CHARS
    ? `${plan.slice(0, MAX_PLAN_CHARS)}\n\n_The plan is longer than can be shown here.${file ? ` All of it is in ${file}.` : ""}_`
    : plan;
  const missing = file
    ? `The agent did not include the plan text. The plan is in ${file}.`
    : "The agent did not include the plan text. Choose Keep planning and ask for it in the chat.";
  return {
    threadId,
    turnId,
    requestId,
    ...(toolUseID ? { toolUseId: toolUseID } : {}),
    document: { title: "Plan", markdown: markdown || missing },
    questions: [{
      id: PLAN_QUESTION_ID,
      header: "Plan",
      question: "The plan is ready. Start the work?",
      options: [
        { label: GO_ON, description: GO_ON_DETAIL[next] },
        ...(next === "acceptEdits" ? [] : [{ label: GO_ON_ACCEPT_EDITS, description: GO_ON_DETAIL.acceptEdits }]),
        { label: KEEP_PLANNING, description: "Or type below what to change" },
      ],
      multiSelect: false,
    }],
  };
}

export function parsePlanReply(result, error, { input, toolUseID, session }) {
  const tool = toolUseID ? { toolUseID } : {};
  const deny = (message) => ({ behavior: "deny", message, ...tool });
  const chosen = !error && result?.action === "answer" ? result.answers?.[PLAN_QUESTION_ID] : undefined;
  const answer = typeof chosen === "string" ? chosen.trim() : "";
  if (!answer) {
    return deny("The plan was not approved and no reason was given. Stay in plan mode, stop here and wait for the next message.");
  }
  if (answer === KEEP_PLANNING) {
    return deny("The plan is not approved yet. Stay in plan mode, stop here and wait for the next message, which will say what to change.");
  }
  if (answer !== GO_ON && answer !== GO_ON_ACCEPT_EDITS) {
    return deny(`The plan is not approved yet. Stay in plan mode and change the plan according to this remark:\n${answer.slice(0, MAX_REMARK_CHARS)}`);
  }
  const mode = answer === GO_ON ? modeAfterPlan(session) : "acceptEdits";
  return {
    behavior: "allow",
    updatedInput: input && typeof input === "object" ? input : {},
    updatedPermissions: [{ type: "setMode", mode, destination: "session" }],
    ...tool,
  };
}
