import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { MessageSegment, NormalizedChatMessage, TimelineItem } from "@codeterm/chat-core";
import claudePlugin from "../../../plugins/provider-claude/src/plugin";
import { installTestIo } from "../../../plugins/provider-shared/tests/hostIo";
import { enrichTimelineItems } from "./chatEnrichment";

(globalThis as { host?: unknown }).host = installTestIo({ manifestJson: () => "null", log: () => undefined });

const fixtures = JSON.parse(readFileSync(new URL("../../../tests/fixtures/message-envelope.json", import.meta.url), "utf8")) as Array<{ name: string; raw: string; segments: MessageSegment[] }>;
const item = (message: NormalizedChatMessage): TimelineItem => ({ kind: "message", message });
{
  const body = "opaque handoff payload";
  const attrs = { from: "system", context: "provider-handoff", label: "Codex", model: "GPT-6.2-Sol" };
  const earlier = item({ id: "earlier", type: "assistant", content: "earlier answer" });
  const boundary = item({ id: "boundary", type: "system", content: "synthetic boundary", systemSubtype: "provider_handoff" });
  const handoff = item({ id: "handoff", type: "user", content: body, segments: [{ type: "frame", from: "system", kind: "system", attrs, body, tip: null }] });
  const rows = enrichTimelineItems([earlier, boundary, handoff], new WeakMap());
  assert.deepEqual(rows.map((entry) => entry.msg.content), ["earlier answer", body]);
  assert.deepEqual(rows[1].origin, { kind: "system", context: "provider-handoff" });
  assert.equal(rows[1].msg.routing?.label, "Codex");
  assert.equal(rows[1].msg.routing?.model, "GPT-6.2-Sol");
}
{
  // The restart prompt is host bookkeeping; owner words merged into the same record stay.
  const attrs = { from: "system", context: "turn-resume" };
  const frame = { type: "frame", from: "system", kind: "system", attrs, body: "opaque resume", tip: null } as MessageSegment;
  const alone = item({ id: "resume", type: "user", content: "opaque resume", segments: [frame] });
  const merged = item({ id: "merged", type: "user", content: "opaque owner words", segments: [frame, { type: "text", text: "opaque owner words" }] });
  const tagged = item({ id: "tagged", type: "user", content: "opaque resume", inboundKind: "system", fromContext: "turn-resume" });
  assert.deepEqual(enrichTimelineItems([alone, merged, tagged], new WeakMap()).map((entry) => entry.msg.content.trim()), ["opaque owner words"]);
}
const screenshot = fixtures.find((fixture) => fixture.name === "owner merged screenshot")!;
for (const provider of ["claude", "codex", "opencode", "plugin"]) {
  const raw: NormalizedChatMessage = { id: provider, provider, type: "user", content: screenshot.raw, segments: screenshot.segments };
  const cache = new WeakMap();
  const entries = enrichTimelineItems([item(raw)], cache);
  assert.equal(entries.length, 2);
  assert.equal(entries[0].origin, undefined);
  assert.equal(entries[0].msg.content.trim(), "какой щас план?");
  assert.deepEqual(entries[1].origin, { kind: "tab", title: "Probe", tabIdShort: "41f7661c", model: "gpt-6.1-sol" });
  assert.equal(entries[1].msg.content.trim(), "Harness preflight caught ... Product code untouched.");
  assert.equal(enrichTimelineItems([item(raw)], cache)[0], entries[0]);
  assert.equal(raw.content, screenshot.raw);
}
for (const name of ["fenced example", "unclosed tag", "indented tag is content", "tool result is content", "opening tag cut before its close"]) {
  const fixture = fixtures.find((entry) => entry.name === name)!;
  const [entry] = enrichTimelineItems([item({ id: name, type: "user", content: fixture.raw, segments: fixture.segments })], new WeakMap());
  assert.equal(entry.origin, undefined);
  assert.equal(entry.msg.content, fixture.raw);
}
{
  const raw: NormalizedChatMessage = { id: "plugin", type: "user", content: "opaque", segments: [{ type: "text", text: "opaque" }], fromPlugin: "plugin-id", fromLabel: "Plugin", inboundKind: "plugin" };
  const [entry] = enrichTimelineItems([item(raw)], new WeakMap());
  assert.equal(entry.msg.fromPlugin, "plugin-id");
  assert.equal(entry.msg.inboundKind, "plugin");
}
{
  const before: NormalizedChatMessage = { id: "stream", type: "assistant", content: "a" };
  const after = { ...before, content: "ab" };
  const entries = enrichTimelineItems([item(before), item(after)], new WeakMap());
  assert.equal(entries.length, 1);
  assert.equal(entries[0].msg, after);
}
{
  const raw: NormalizedChatMessage = { id: "no-trust", type: "user", content: '<domios from="tab" tab="a">literal</domios>' };
  assert.equal(enrichTimelineItems([item(raw)], new WeakMap())[0].origin, undefined);
}
{
  // Stored rows from before Neighbor frame parsing retain their unknown-frame projection.
  const body = "Friend: \"QA Peer\"\nFriendship: f1\nMessage: m2\nKind: \"answer\"\nIn reply to: m1\nReply through the encrypted Neighbor channel.\n\nR161-PUBLIC-CONTROL-B";
  const attrs = { from: "neighbor", friendship: "f1", label: "uid", tab: "" };
  const raw: NormalizedChatMessage = { id: "neighbor", type: "user", content: `<domios from="neighbor" friendship="f1" label="uid" tab="">${body}</domios>`,
    segments: [{ type: "unknown_frame", raw: "", attrs, body }] };
  const [entry] = enrichTimelineItems([item(raw)], new WeakMap());
  assert.equal(entry.origin?.kind, "neighbor");
  assert.equal(entry.origin?.kind === "neighbor" ? entry.origin.friend : null, "QA Peer");
  assert.equal(entry.msg.content, "R161-PUBLIC-CONTROL-B");
  assert.deepEqual(entry.msg.segments, [{ type: "text", text: "R161-PUBLIC-CONTROL-B" }], "the bubble shows only the friend's words");
}
{
  // Since 29d29865b7 the daemon parses the routed envelope as a "neighbor" frame, with its own text segments and the tip apart.
  const attrs = { from: "neighbor", friend: "QA Peer", friendship: "f1", message: "m3", kind: "question" };
  const raw: NormalizedChatMessage = { id: "neighbor-frame", type: "user", content: "<domios from=\"neighbor\">…</domios>",
    segments: [{ type: "frame", kind: "neighbor", from: "neighbor", attrs, body: "Is 2 &lt; 3?", tip: "Reply through domios account neighbors send.",
      segments: [{ type: "text", text: "Is 2 &lt; 3?" }] }] };
  const [entry] = enrichTimelineItems([item(raw)], new WeakMap());
  assert.deepEqual(entry.origin, { kind: "neighbor", friendshipId: "f1", message: "m3", friend: "QA Peer", messageKind: "question",
    instruction: "Reply through domios account neighbors send." });
  assert.deepEqual(entry.msg.segments, [{ type: "text", text: "Is 2 < 3?" }], "the bubble shows the friend's words as written");
}
{
  const records = JSON.parse(readFileSync(new URL("../../../plugins/provider-claude/tests/fixtures/model-switch/live-command-records.json", import.meta.url), "utf8")) as Array<{ uuid: string; message: { content: string } }>;
  const parse = claudePlugin.parseSessionDelta;
  assert.ok(parse, "bundled provider exposes session parsing");
  const delta = parse(records.map((record) => JSON.stringify(record)).join("\n") + "\n") as {
    messages: Array<{ role: string; uuid: string; blocks: Array<{ kind: string; data: { text?: string; subtype?: string } }> }>;
  };
  const modelEcho = delta.messages.find((message) => message.uuid === records[0].uuid);
  assert.ok(modelEcho);
  assert.equal(modelEcho.role, "system");
  assert.equal(modelEcho.blocks[0].data.subtype, "model_switch_command");
  const expected = [{ record: records[2], name: "/effort", args: "low" }];
  assert.equal(delta.messages.length, records.length);
  for (const { record, name, args } of expected) {
    const rich = delta.messages.find((message) => message.uuid === record.uuid);
    assert.ok(rich, "live command reaches the provider projection");
    const content = rich.blocks.filter((block) => block.kind === "text").map((block) => block.data.text ?? "").join("\n");
    assert.equal(rich.role, "user");
    assert.equal(content, record.message.content);
    for (const segments of [undefined, [{ type: "text" as const, text: content }]]) {
      const raw: NormalizedChatMessage = { id: record.uuid, type: "user", content, segments };
      const [entry] = enrichTimelineItems([item(raw)], new WeakMap());
      assert.deepEqual(entry.origin, { kind: "command", commands: [{ name, args, stdout: undefined }] });
      assert.equal(entry.msg.content, "");
      assert.equal(raw.content, record.message.content);
    }
  }
}
console.log("envelope enrichment: current envelope and live command cases passed");
{
  // Gemini CLI replays its own setup as a user message on load: it is context, never a bubble the owner wrote.
  const block = "<session_context>\nopaque setup\n</session_context>";
  const whole = (id: string, content: string, segments?: MessageSegment[]): NormalizedChatMessage => ({ id, type: "user", content, segments });
  const [notice] = enrichTimelineItems([item(whole("setup", `\n${block}\n`))], new WeakMap());
  assert.equal(notice.msg.type, "system");
  assert.equal(notice.msg.systemSubtype, "environment_context");
  assert.equal(notice.msg.collapsed, true);
  assert.ok(notice.msg.content.includes("opaque setup"), "the block stays readable behind the notice");
  assert.equal(notice.origin, undefined);

  const merged = whole("merged", `${block}\n\nopaque first prompt`, [{ type: "text", text: `${block}\n\nopaque first prompt` }] as MessageSegment[]);
  const entries = enrichTimelineItems([item(merged)], new WeakMap());
  assert.deepEqual(entries.map((entry) => entry.msg.type), ["system", "user"], "a merged first prompt keeps its own bubble");
  assert.equal(entries[1].msg.content, "opaque first prompt");
  assert.equal(new Set(entries.map((entry) => entry.msg.id)).size, 2);

  for (const content of [`quoted ${block}`, "<session_context>still open"]) {
    const [plain] = enrichTimelineItems([item(whole("plain", content))], new WeakMap());
    assert.equal(plain.msg.type, "user", "prose that merely quotes the tag stays the owner's words");
  }
}
{
  // A system or CLI notice with no words leaves no bare "System · CLI" card; one with words still shows.
  const cli = (id: string, body: string): NormalizedChatMessage => ({ id, type: "user", content: `<domios from="cli">${body}</domios>`,
    segments: [{ type: "frame", kind: "system", from: "cli", attrs: { from: "cli" }, body, tip: null }] as MessageSegment[] });
  const empty = cli("cli-empty", "  ");
  const spoken = cli("cli-spoken", "Reply with exactly: NEXT-TURN-OK");
  const entries = enrichTimelineItems([item(empty), item(spoken)], new WeakMap());
  assert.deepEqual(entries.map((entry) => entry.msg.sourceMessageId), ["cli-spoken"]);
  assert.deepEqual(entries[0].origin, { kind: "system", context: "CLI" });
  const metadata = (id: string, content: string): NormalizedChatMessage => ({
    id, type: "user", content, inboundKind: "system", fromContext: "CLI",
  });
  const normalized = enrichTimelineItems([
    item(metadata("empty-normalized", " ")),
    item(metadata("spoken-normalized", "opaque retained notice")),
    item({ ...metadata("attachment-normalized", ""), segments: [{ type: "attachment", kind: "file", path: "/fixture/report.txt" }] as MessageSegment[] }),
  ], new WeakMap());
  assert.deepEqual(normalized.map(entry => entry.msg.sourceMessageId ?? entry.msg.id), ["spoken-normalized", "attachment-normalized"]);
}
