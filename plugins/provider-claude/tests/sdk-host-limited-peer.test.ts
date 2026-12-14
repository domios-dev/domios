import assert from "node:assert/strict";
import {
  LIMITED_PEER_ORIGIN, OWNER_ORIGIN, OWNER_SUBSCRIPTION_SCOPE, validateTurnScopeAndAuthority,
} from "../sdk-host/environment.mjs";
import { RPC_ERROR } from "../sdk-host/protocol.mjs";
import { cleanup } from "./fixtures/live-turn";
import { settingsTurn, tick } from "./fixtures/settings-turn";

// A limited peer's message never ends background work the owner's chat still runs.
const fromPeer = { prompt: "x", turnId: "p", sendId: "p", hostTurnOrigin: LIMITED_PEER_ORIGIN };
{
  const t = await settingsTurn({ background: true });
  await t.endFirst();
  await assert.rejects(t.mgr.handle("turn/start", fromPeer), (error: any) => error.rpcCode === RPC_ERROR.BACKPRESSURE);
  assert.deepEqual([t.live.closed, t.queries.length], [false, 1]);
  const next = await t.begin();
  assert.equal(next.live, t.live, "the owner goes on in the same process");
  await next.end();

  t.live.emit({ type: "system", subtype: "task_notification", task_id: "b1", status: "completed", summary: "done" });
  await tick();
  const peer = await t.begin({ hostTurnOrigin: LIMITED_PEER_ORIGIN });
  assert.notEqual(peer.live, t.live, "it runs on its own once the work is done");
  await t.mgr.close();
}

// It may use the subscription, and separately paid access only after the owner confirmed that.
{
  const launchScope: any = Object.fromEntries(
    ["installationId", "accountId", "launchProfile", "configDir", "endpoint", "selectedBillingMethod"].map((key) => [key, null]),
  );
  launchScope.subscriptionScope = OWNER_SUBSCRIPTION_SCOPE;
  const allowed = (hostTurnOrigin: string, auth: object) => validateTurnScopeAndAuthority({
    launchScope, sessionScope: launchScope, params: { hostTurnOrigin },
    auth: { allowedForInference: true, confirmedBillingMethod: null, ...auth }, fallbackReason: "",
  } as any).ok;
  const cloud = { billingMode: "unknown", apiProvider: "bedrock" };
  for (const [auth, peer] of [
    [{ billingMode: "subscription" }, true],
    [{ billingMode: "api" }, false],
    [{ billingMode: "sso" }, false],
    [cloud, false],
    [{ billingMode: "api", confirmedBillingMethod: "api" }, true],
    [{ ...cloud, confirmedBillingMethod: "api" }, true],
  ] as const) {
    assert.equal(allowed(LIMITED_PEER_ORIGIN, auth), peer, JSON.stringify(auth));
    assert.equal(allowed(OWNER_ORIGIN, auth), true);
  }
}

// Full access the rules of this computer forbid is told once, with the mode that really runs.
{
  const t = await settingsTurn();
  await t.endFirst();
  await t.set({ mode: "full-access" });
  const next = await t.begin();
  for (let i = 0; i < 2; i += 1) next.live.emit({ type: "system", subtype: "init", model: "m", permissionMode: "default" });
  await tick();
  assert.equal(t.shown().mode, "approval-required");
  assert.equal(t.notices().length, 1);
  await t.mgr.close();
}

cleanup();
console.log("limited peer: ok");
