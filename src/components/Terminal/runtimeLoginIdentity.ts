import type { AgentRuntimeState } from "../../lib/agentRuntimeState";

export function publicLoginView(state: AgentRuntimeState): AgentRuntimeState {
  const login = state.login;
  const privateLogin = login && (login.url || login.userCode || login.instructions || login.error);
  if (!privateLogin && !state.codeSubmission?.reason) return state;
  const result = {...state};
  if (login) {
    result.login = {...login};
    delete result.login.url; delete result.login.userCode; delete result.login.instructions; delete result.login.error;
  }
  if (state.codeSubmission?.reason) {
    result.codeSubmission = {...state.codeSubmission};
    delete result.codeSubmission.reason;
  }
  return result;
}

function bindingKey(binding: AgentRuntimeState["loginBinding"]) {
  return [binding?.installationId, binding?.tabId, binding?.providerId, binding?.account,
    binding?.sessionId, binding?.nonce, binding?.epoch];
}

export function loginIdentityKey(state?: AgentRuntimeState): string {
  const identity = state?.loginIdentity;
  return JSON.stringify([identity?.instance, identity?.revision, identity?.loginId ?? state?.login?.loginId,
    ...bindingKey(identity?.binding ?? state?.loginBinding)]);
}

export function loginAttemptKey(state?: AgentRuntimeState): string {
  const identity = state?.loginIdentity;
  return JSON.stringify([identity?.instance, identity?.loginId ?? state?.login?.loginId,
    ...bindingKey(identity?.binding ?? state?.loginBinding)]);
}

export function newerLoginState(candidate: AgentRuntimeState, current: AgentRuntimeState, instances: Set<string>, allowEqual = true): boolean {
  const next = candidate.loginIdentity;
  const previous = current.loginIdentity;
  if (!next) return !previous && Boolean(candidate.login || !current.login);
  if (!previous) return true;
  if (next.instance !== previous.instance) return !instances.has(next.instance);
  return allowEqual ? next.revision >= previous.revision : next.revision > previous.revision;
}
