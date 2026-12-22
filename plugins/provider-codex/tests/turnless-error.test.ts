import assert from "node:assert/strict";
import { createRequire } from "node:module";
import type { RuntimeContext } from "../../../packages/plugin-sdk/src/agentRuntime.ts";
import * as sourceHooks from "../src/runtime.ts";

const require = createRequire(import.meta.url);
const bundleHooks = require("../dist/runtime.cjs") as typeof sourceHooks;

const ctx: RuntimeContext = {
  tabId: "tab-1",
  cwd: "/tmp/project",
  threadId: "thread-1",
  bindingNonce: "nonce-1",
  epoch: 1,
  settings: { model: "gpt-5.6-luna" },
  claimedSends: [],
};

for (const [label, hooks] of [
  ["source", sourceHooks],
  ["bundle", bundleHooks],
] as const) {
  const fatal = hooks.runtimeReduce(ctx, null, [
    {
      kind: "notification",
      method: "error",
      params: {
        threadId: "thread-1",
        willRetry: false,
        error: { message: "compaction failed upstream" },
      },
    },
  ]);
  const itemEvent = fatal.events.find((e) => e.kind === "chatItem");
  assert.ok(itemEvent && itemEvent.kind === "chatItem", `${label}: turnless error must emit chatItem`);
  assert.equal(itemEvent.item.type, "system", label);
  assert.equal(itemEvent.item.systemSubtype, "api_error", label);
  assert.match(itemEvent.item.content, /compaction failed upstream/, label);

  const retry = hooks.runtimeReduce(ctx, null, [
    {
      kind: "notification",
      method: "error",
      params: {
        threadId: "thread-1",
        willRetry: true,
        error: { message: "transient retry" },
      },
    },
  ]);
  assert.equal(
    retry.events.find((e) => e.kind === "chatItem"),
    undefined,
    `${label}: retrying turnless error must not clear compaction hold`,
  );
}

console.log("codex turnless error notification tests passed");
