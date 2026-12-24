import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import type { AgentRuntime, ChatAttachment, Operation, RuntimeContext, RuntimeFrame } from "@codeterm/plugin-sdk";

const sandbox = vm.createContext({ module: { exports: {} }, exports: {}, host: new Proxy({}, {
  get: () => { throw new Error("Image planning accessed host"); },
}) });
sandbox.exports = sandbox.module.exports;
vm.runInContext(fs.readFileSync(new URL("../plugin.js", import.meta.url), "utf8"), sandbox);
const hooks = sandbox.module.exports.default as AgentRuntime;
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value));
const context: RuntimeContext = { tabId: "images", cwd: "/work", hostVersion: "1.25.0", epoch: 1,
  bindingNonce: "nonce", threadId: "thread", settings: {}, providerSettings: {}, claimedSends: [], activeTurns: [], threadParents: [] };
let checks = 0;
for (const count of [1, 3]) {
  for (const withExtraFields of [false, true]) {
    const paths = Array.from({ length: count }, (_, index) => `/var/folders/temp/Screenshot ${index}.png`);
    const text = `inspect ${paths.map((p, i) => `<domios type="attachment" kind="image" path="${p}" label="image${i + 1}" />`).join(" ")}`;
    const attachments: ChatAttachment[] = [
      ...paths.map((p, index) => withExtraFields
        ? { id: `image-${index}`, mimeType: "image/png", path: p, data: "cGl4ZWxz", url: "https://example.invalid/x.png" }
        : { id: `attachment:${p}`, mimeType: "image/png", path: p }),
      ...(withExtraFields ? [{ id: "pathless", mimeType: "image/png", data: "cGl4ZWxz" }] : []),
    ];
    const input = { text, attachments };
    const expected = [{ type: "text", text }, ...paths.map(path => ({ type: "localImage", path }))];
    for (const busy of [false, true]) {
      const ctx = { ...context, ...(busy ? { activeTurnId: "active" } : {}) };
      const op: Operation = { kind: "submitTurn", threadId: "thread", sendId: "send", input, settings: {},
        ...(busy ? { activeTurnId: "active" } : {}) };
      const plan = plain(hooks.runtimePlan(ctx, op));
      assert.equal(plan.action.kind, "request");
      if (plan.action.kind !== "request") throw new Error("Request absent");
      assert.equal(plan.action.call.method, busy ? "turn/steer" : "turn/start");
      assert.deepEqual((plan.action.call.params as { input: unknown }).input, expected);
      if (busy) {
        const fallback = plain(hooks.runtimeResponse(ctx, op, plan.state, { kind: "error",
          error: { code: -32600, message: "no active turn to steer" } }));
        assert.equal(fallback.kind, "continue");
        if (fallback.kind !== "continue" || fallback.plan.action.kind !== "request") throw new Error("Fallback absent");
        assert.equal(fallback.beforeAcceptance, true);
        assert.equal(fallback.plan.action.call.method, "turn/start");
        assert.deepEqual((fallback.plan.action.call.params as { input: unknown }).input, expected);
      }
      checks++;
    }
  }
}

// Delivery evidence depends only on exact send id, thread, turn, and exact text (all, fewer, or no localImage).
const tagText = 'inspect <domios type="attachment" kind="image" path="C:/images/a.png" /> <domios type="attachment" kind="image" path="C:/images/b.png" />';
const twoClaims: ChatAttachment[] = [
  { id: "attachment:C:/images/a.png", mimeType: "image/png", path: "C:/images/a.png" },
  { id: "attachment:C:/images/b.png", mimeType: "image/png", path: "C:/images/b.png" },
];
const claimCtx: RuntimeContext = {
  ...context,
  claimedSends: [{ sendId: "send-ev", threadId: "thread", input: { text: tagText, attachments: twoClaims } }],
};
for (const [label, echoParts] of [
  ["echo with all localImages", [{ type: "text", text: tagText }, { type: "localImage", path: "C:/images/a.png" }, { type: "localImage", path: "C:/images/b.png" }]],
  ["echo with fewer localImages", [{ type: "text", text: tagText }, { type: "localImage", path: "C:/images/a.png" }]],
  ["echo with no localImages", [{ type: "text", text: tagText }]],
] as const) {
  const frame: RuntimeFrame = {
    kind: "notification",
    method: "item/completed",
    params: {
      threadId: "thread",
      turnId: "turn-1",
      item: { id: "item-1", type: "userMessage", clientId: "send-ev", content: [...echoParts] },
    },
  };
  const reduced = plain(hooks.runtimeReduce(claimCtx, null, [frame]));
  const evidence = reduced.events.find(event => event.kind === "sendEvidence");
  assert.ok(evidence, `expected sendEvidence for ${label}`);
  checks++;
}
const negatives: Array<[string, RuntimeFrame]> = [
  ["other text", { kind: "notification", method: "item/completed", params: { threadId: "thread", turnId: "turn-1", item: { id: "item-1", type: "userMessage", clientId: "send-ev", content: [{ type: "text", text: `${tagText} extra` }, { type: "localImage", path: "C:/images/a.png" }, { type: "localImage", path: "C:/images/b.png" }] } } }],
  ["other client id", { kind: "notification", method: "item/completed", params: { threadId: "thread", turnId: "turn-1", item: { id: "item-1", type: "userMessage", clientId: "other-send", content: [{ type: "text", text: tagText }, { type: "localImage", path: "C:/images/a.png" }, { type: "localImage", path: "C:/images/b.png" }] } } }],
  ["other thread", { kind: "notification", method: "item/completed", params: { threadId: "other-thread", turnId: "turn-1", item: { id: "item-1", type: "userMessage", clientId: "send-ev", content: [{ type: "text", text: tagText }, { type: "localImage", path: "C:/images/a.png" }, { type: "localImage", path: "C:/images/b.png" }] } } }],
];
for (const [label, frame] of negatives) {
  const reduced = plain(hooks.runtimeReduce(claimCtx, null, [frame]));
  assert.equal(reduced.events.some(event => event.kind === "sendEvidence"), false, `unexpected sendEvidence for ${label}`);
  checks++;
}
console.log(`runtime image start/steer/fallback/evidence: ${checks} checks passed`);
