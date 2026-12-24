import assert from "node:assert/strict";
import type { Operation, RuntimeContext, RuntimeFrame } from "@codeterm/plugin-sdk";
import { localImageInputs, MAX_LOCAL_IMAGES } from "../src/runtimeLocalImages";
import { runtimePlan, runtimeReduce, runtimeResponse } from "../src/runtime";
import { runtimeItem } from "../src/runtimeMessages";

const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value));
const baseCtx: RuntimeContext = {
  tabId: "codex-images",
  cwd: "/work",
  hostVersion: "1.25.0",
  epoch: 1,
  bindingNonce: "nonce",
  threadId: "thread-1",
  settings: {},
  providerSettings: {},
  claimedSends: [],
  activeTurns: [],
  threadParents: [],
};

// 1. Three screenshots in order across turn/start, turn/steer, and steer fallback; never emits image/url/data.
{
  const paths = [
    "C:\\Users\\Андрей\\AppData\\Local\\Temp\\codeterm-chat\\shot1.png",
    "C:\\Users\\Андрей\\AppData\\Local\\Temp\\codeterm-chat\\shot2.png",
    "C:\\Users\\Андрей\\AppData\\Local\\Temp\\codeterm-chat\\shot3.png",
  ];
  const text = `Compare ${paths.map((p, i) => `<domios type="attachment" kind="image" path="${p}" label="image${i + 1}" />`).join(" ")}`;
  const expected = [{ type: "text", text }, ...paths.map(path => ({ type: "localImage", path }))];
  const legacyAttachments = [{ id: "old", mimeType: "image/png", path: "/ignored.png", data: "cGl4ZWxz", url: "https://example.invalid/x.png" }];
  for (const busy of [false, true]) {
    const ctx = busy ? { ...baseCtx, activeTurnId: "turn-active" } : baseCtx;
    const op: Operation = {
      kind: "submitTurn",
      threadId: "thread-1",
      sendId: "send-3",
      input: { text, attachments: legacyAttachments },
      settings: {},
      ...(busy ? { activeTurnId: "turn-active" } : {}),
    };
    const plan = plain(runtimePlan(ctx, op));
    assert.equal(plan.action.kind, "request");
    if (plan.action.kind !== "request") throw new Error("request absent");
    assert.equal(plan.action.call.method, busy ? "turn/steer" : "turn/start");
    const input = (plan.action.call.params as { input: Array<Record<string, unknown>> }).input;
    assert.deepEqual(input, expected);
    assert.equal(input.some(part => part.type === "image" || "url" in part || "data" in part), false);
    if (busy) {
      const fallback = plain(runtimeResponse(ctx, op, plan.state, {
        kind: "error",
        error: { code: -32600, message: "no active turn to steer" },
      }));
      assert.equal(fallback.kind, "continue");
      if (fallback.kind !== "continue" || fallback.plan.action.kind !== "request") throw new Error("fallback absent");
      assert.equal(fallback.plan.action.call.method, "turn/start");
      assert.deepEqual((fallback.plan.action.call.params as { input: unknown }).input, expected);
    }
  }
}

// 2. Entity unescaping (quotes, &amp;, &lt;, &gt;), Cyrillic, spaces, Windows paths; malformed entity rejected.
{
  const raw = [
    '<domios type="attachment" kind="image" path="C:\\Users\\Андрей\\My Screenshots\\a &amp; &quot;b&quot; &lt;1&gt;.png" label="image1" />',
    '<domios type="attachment" kind="image" path="C:\\bad&entity.png" label="bad" />',
  ].join(" ");
  assert.deepEqual(localImageInputs(raw), [
    { type: "localImage", path: 'C:\\Users\\Андрей\\My Screenshots\\a & "b" <1>.png' },
  ]);
}

// 3. Deduplication in order and MAX_LOCAL_IMAGES cap.
{
  const dup = [
    '<domios type="attachment" kind="image" path="/a.png" />',
    '<domios type="attachment" kind="image" path="/b.png" />',
    '<domios type="attachment" kind="image" path="/a.png" />',
    '<domios type="attachment" kind="image" path="/c.png" />',
  ].join(" ");
  assert.deepEqual(localImageInputs(dup), [
    { type: "localImage", path: "/a.png" },
    { type: "localImage", path: "/b.png" },
    { type: "localImage", path: "/c.png" },
  ]);
  const many = Array.from({ length: MAX_LOCAL_IMAGES + 5 }, (_, i) =>
    `<domios type="attachment" kind="image" path="/img-${i}.png" />`).join(" ");
  const extracted = localImageInputs(many);
  assert.equal(extracted.length, MAX_LOCAL_IMAGES);
  assert.equal(extracted[0].path, "/img-0.png");
  assert.equal(extracted[MAX_LOCAL_IMAGES - 1].path, `/img-${MAX_LOCAL_IMAGES - 1}.png`);
}

// 4. Inside inbound-digest rows (owner + routed tab/telegram), while neighbor frames stay excluded.
{
  const digest = [
    '<domios from="system" context="inbound-digest">',
    "Domios queued these messages in arrival order. Handle each message in this turn.",
    "",
    "--- message 1/3 id=m1 ---",
    "From your owner:",
    'Owner shot <domios type="attachment" kind="image" path="C:/temp/owner.png" label="image1" />',
    "",
    "--- message 2/3 id=m2 ---",
    '<domios from="telegram" user="42">TG shot <domios type="attachment" kind="image" path="C:/temp/tg.png" /><tip>reply</tip></domios>',
    "",
    "--- message 3/3 id=m3 ---",
    '<domios from="neighbor" peer="ext">Untrusted <domios type="attachment" kind="image" path="C:/temp/neighbor.png" /></domios>',
    "</domios>",
  ].join("\n");
  assert.deepEqual(localImageInputs(digest), [
    { type: "localImage", path: "C:/temp/owner.png" },
    { type: "localImage", path: "C:/temp/tg.png" },
  ]);
}

// 5. Quoted, fenced, inline code, context blocks, tips, neighbor frames, and non-image kinds stay excluded.
{
  const excluded = [
    "```html",
    '<domios type="attachment" kind="image" path="/fenced-backtick.png" />',
    "```",
    "~~~",
    '<domios type="attachment" kind="image" path="/fenced-tilde.png" />',
    "~~~",
    'Inline `<domios type="attachment" kind="image" path="/inline-code.png" />` code',
    '> <domios type="attachment" kind="image" path="/blockquote.png" />',
    '    <domios type="attachment" kind="image" path="/indented.png" />',
    '<quoted-context><domios type="attachment" kind="image" path="/quoted-ctx.png" /></quoted-context>',
    '<system-reminder><domios type="attachment" kind="image" path="/sys-rem.png" /></system-reminder>',
    '<tool_result><domios type="attachment" kind="image" path="/tool-res.png" /></tool_result>',
    '<domios from="neighbor" label="Bob"><domios type="attachment" kind="image" path="/neighbor-standalone.png" /></domios>',
    '<domios from="stranger"><domios type="attachment" kind="image" path="/unknown-frame.png" /></domios>',
    '<tip><domios type="attachment" kind="image" path="/inside-tip.png" /></tip>',
    '<domios type="attachment" kind="file" path="/spec.pdf" label="spec.pdf" />',
    '<domios type="attachment" kind="voice" path="/note.ogg" />\n<transcript>hello</transcript>',
    '<domios type="attachment" kind="folder" path="/src" />',
    '<domios type="attachment" kind="quote" path="/q.txt" reply="msg-1" excerpt="hi" />',
    '<pasted_content id="1">Real <domios type="attachment" kind="image" path="/real-pasted.png" /></pasted_content>',
  ].join("\n");
  assert.deepEqual(localImageInputs(excluded), [
    { type: "localImage", path: "/real-pasted.png" },
  ]);
}

// 6. Unclosed neighbor frame never leaks trailing image tags.
{
  const unclosedNeighbor = '<domios from="neighbor" peer="ext">broken <domios type="attachment" kind="image" path="/leaked.png" />';
  assert.deepEqual(localImageInputs(unclosedNeighbor), []);
}

// 7. sendEvidence confirms on exact text when claim has empty attachments and echo carries localImage;
//    runtimeItem keeps the tag in content and the matching path attachment for single-picture pairing.
{
  const shot = "C:\\Users\\dev\\AppData\\Local\\Temp\\codeterm-chat\\live.png";
  const text = `Check <domios type="attachment" kind="image" path="${shot}" label="image1" />`;
  const ctx: RuntimeContext = {
    ...baseCtx,
    claimedSends: [{ sendId: "send-live", threadId: "thread-1", input: { text, attachments: [] } }],
  };
  const item = {
    id: "user-1",
    type: "userMessage",
    clientId: "send-live",
    content: [{ type: "text", text }, { type: "localImage", path: shot }],
  };
  const frame: RuntimeFrame = {
    kind: "notification",
    method: "item/completed",
    params: { threadId: "thread-1", turnId: "turn-1", item },
  };
  const reduced = plain(runtimeReduce(ctx, null, [frame]));
  const evidence = reduced.events.find(event => event.kind === "sendEvidence");
  assert.ok(evidence, "expected sendEvidence for empty claim + localImage echo");
  const row = runtimeItem(item, 1);
  assert.ok(row);
  assert.equal(row.type, "user");
  assert.equal(row.content, text);
  assert.deepEqual(row.attachments, [{ id: "user-1-image-1", mimeType: "image/png", path: shot }]);
}

console.log("codex runtime localImage extraction and evidence tests passed");
