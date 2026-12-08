import assert from "node:assert/strict";
import { restartCooldownSeconds, restartRecovery } from "./restartRecovery";

const fresh = { actionError: null, startingNewSession: false, onStartNewSession: async () => {} } as never;

assert.equal(restartCooldownSeconds('HTTP 429: {"error":"rate limited","retry_after_secs":15}'), 15);
assert.equal(restartCooldownSeconds("rate limited (retry_after_secs 15)"), 15);
assert.equal(restartCooldownSeconds("LaunchWriteFailed: closed"), null);

// A rate-limited restart reads as a wait in progress, not a failure.
const view = restartRecovery("Restart", { title: "The agent exited" },
  { restart: async () => {}, restarting: false, error: null, retryInSeconds: 15 }, fresh);
assert.equal(view.busy, true);
assert.equal(view.primary?.label, "Restart");
assert.equal(view.primary?.loading, true);
assert.match(view.title, /15/);

console.log("restartRecovery: ok");
