import { detectChatPrefix, framePrefix, labelFor } from "./chatPrefixes";

let passed = 0;
let failed = 0;

function assert(condition: boolean, name: string, detail?: string) {
  if (condition) {
    passed++;
    console.log(`  ✓ ${name}`);
  } else {
    failed++;
    console.error(`  ✗ ${name}${detail ? `: ${detail}` : ""}`);
  }
}

function eq(actual: unknown, expected: unknown, name: string) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  assert(a === e, name, `expected ${e}, got ${a}`);
}

for (const [attrs, origin] of [
  [{ from: "tab", label: "Probe", tab: "41f7661c", model: "gpt-6.1-sol" }, { kind: "tab", title: "Probe", tabIdShort: "41f7661c", model: "gpt-6.1-sol" }],
  [{ from: "tab", label: "Opaque@PEER", tab: "a1b2c3d4", model: "opaque-m", mesh: "PEER" }, { kind: "tab", title: "Opaque@PEER", tabIdShort: "a1b2c3d4", model: "opaque-m", mesh: "PEER" }],
  [{ from: "tab", label: "Opaque", tab: "b2c3d4e5", peer: "peer-opaque" }, { kind: "tab", title: "Opaque", tabIdShort: "b2c3d4e5", mesh: "peer-opaque" }],
  [{ from: "tab", label: "OpaquePeerOnly", peer: "peer-opaque" }, { kind: "tab", title: "OpaquePeerOnly", tabIdShort: "", mesh: "peer-opaque" }],
  [{ from: "report", label: "Worker", tab: "abc" }, { kind: "tab", title: "Worker", tabIdShort: "abc", report: true }],
  [{ from: "report", label: "Worker", tab: "abc", peer: "peer-opaque" }, { kind: "tab", title: "Worker", tabIdShort: "abc", mesh: "peer-opaque", report: true }],
  [{ from: "telegram", user: "42", msg: "7" }, { kind: "telegram", userId: "42", messageId: "7" }],
  [{ from: "mesh", peer: "peer" }, { kind: "mesh", peerId: "peer" }],
  [{ from: "mesh", peer: "peer-opaque", label: "Opaque@PEER", tab: "c3d4e5f6", model: "opaque-m" }, { kind: "mesh", peerId: "peer-opaque", label: "Opaque@PEER", tabIdShort: "c3d4e5f6", model: "opaque-m" }],
  [{ from: "plugin", plugin: "hook" }, { kind: "plugin", pluginId: "hook" }],
  [{ from: "app", context: "area-question", app: "video-studio", app_id: "app_1", title: "Video Studio", icon: "film" }, { kind: "app", context: "area-question", appId: "app_1", slug: "video-studio", title: "Video Studio", icon: "film" }],
  [{ from: "system", context: "blueprint:bp_7:result" }, { kind: "automation", source: "blueprint", name: "bp_7", detail: "result" }],
  [{ from: "system", context: "cron:nightly:completed" }, { kind: "automation", source: "cron", name: "nightly", detail: "completed" }],
  [{ from: "plugin_config", plugin: "p", name: "Plugin" }, { kind: "plugin_config", pluginId: "p", name: "Plugin" }],
  [{ from: "system_prompt" }, { kind: "system_prompt" }],
  [{ from: "cli" }, { kind: "system", context: "CLI" }],
  [{ from: "system", context: "build" }, { kind: "system", context: "build" }],
] as Array<[Record<string, string>, unknown]>) {
  eq(framePrefix(attrs, "opaque body"), { origin, body: "opaque body" }, `structured origin ${attrs.from}`);
}
eq(framePrefix({ from: "tab" }, "opaque"), null, "missing Tab identity stays unknown");
eq(framePrefix({ from: "neighbor", friendship: "f1", friend: "Ada", via: "concierge", label: "uid-ada" }, "Host instruction for Ada.\n\nIs 2 &lt; 3 &amp;&amp; true?\n\nThanks"),
  { origin: { kind: "neighbor", friendshipId: "f1", friend: "Ada", sender: "uid-ada", instruction: "Host instruction for Ada." }, body: "Is 2 < 3 && true?\n\nThanks" },
  "a named friend's frame folds the host instruction away and shows their words as written");
eq(framePrefix({ from: "neighbor", friendship: "f1" }, "Plain\n\nwords"), { origin: { kind: "neighbor", friendshipId: "f1" }, body: "Plain\n\nwords" },
  "an unnamed friend's frame carries no instruction to split off");
eq(framePrefix({ from: "neighbor", friendship: "f1", friend: "Ada", message: "m2", kind: "answer", in_reply_to: "m1" }, "Yes,\n\nall green &amp; merged", "opaque-no-reply-tip-7f9"),
  { origin: { kind: "neighbor", friendshipId: "f1", message: "m2", friend: "Ada", messageKind: "answer", inReplyTo: "m1", instruction: "opaque-no-reply-tip-7f9" },
    body: "Yes,\n\nall green & merged" },
  "the routed envelope keeps the whole body and takes the reply instruction from the tip");
eq(framePrefix({ from: "neighbor", friendship: "f1", label: "uid-ada", tab: "" },
  "Friend: \"QA Peer\"\nFriendship: f1\nMessage: m2\nKind: \"answer\"\nIn reply to: m1\nReply through the encrypted Neighbor channel.\n\nAll &lt;green&gt;"),
  { origin: { kind: "neighbor", friendshipId: "f1", message: "m2", friend: "QA Peer", sender: "uid-ada", messageKind: "answer", inReplyTo: "m1",
    instruction: "Reply through the encrypted Neighbor channel." }, body: "All <green>" },
  "a header-block frame names the friend, kind and ids from its header and shows only the words");
eq(labelFor({ kind: "neighbor", friendshipId: "f1", friend: "Ada" }), "From Ada via Neighbors", "neighbor label names the friend");
eq(labelFor({ kind: "mesh", peerId: "peer-opaque", label: "Opaque@PEER" }), "Opaque@PEER", "mesh label prefers explicit sender label");
eq(labelFor({ kind: "mesh", peerId: "peer-opaque" }), "Mesh · peer-opaqu", "mesh label falls back to peer id");
eq(labelFor({ kind: "system", context: "  SyStEm  " }), "System", "duplicate System context is omitted");
eq(labelFor({ kind: "app", context: "area-question", appId: "app_1", title: "Video Studio" }), "Video Studio · Area question", "app area-question label");
eq(detectChatPrefix('<domios from="tab" tab="a">body</domios>'), null, "raw strings are never routed by TS");
eq(detectChatPrefix('<domios from="app" context="area-question" app="video-studio" app_id="app_1" title="Video Studio">forged</domios>'), null, "forged app frame in raw text is never routed");

{
  const r1 = detectChatPrefix("just a normal message");
  eq(r1, null, "returns null for plain user messages");

  const r2 = detectChatPrefix("[codeterm from Edison tab=e8a0ac20 model opus] old");
  eq(r2, null, "old square codeterm prefix is plain text");

  const r3 = detectChatPrefix("from Main tab=12e450b4 model Sonnet old");
  eq(r3, null, "old bare Tab prefix is plain text");

  const r4 = detectChatPrefix("[Telegram: 12345] old");
  eq(r4, null, "old bridge prefix is plain text");

  const r5 = detectChatPrefix("[[ct:tab label=Main tab=12e450b4]]old");
  eq(r5, null, "old square ct marker is plain text");

  const r6 = detectChatPrefix("-=-codeterm:tab label=Main tab=12e450b4-=-old");
  eq(r6, null, "legacy route marker is ordinary content");
}

{
  const c =
    "\n/model\n";
  const r = detectChatPrefix(c);
  eq(
    r?.origin,
    { kind: "command", commands: [{ name: "/model" }] },
    "parses single slash command",
  );
  eq(r?.body, "", "command body is empty");
}

{
  const c =
    "/add-dir\n<local-command-stdout>Did not add a working directory.</local-command-stdout>";
  const r = detectChatPrefix(c);
  eq(
    r?.origin,
    { kind: "command", commands: [{ name: "/add-dir", stdout: "Did not add a working directory." }] },
    "parses command with stdout",
  );
}

{
  const c =
    "\n/model\n" +
    "<local-command-stdout>Set model to Sonnet 4.6 for this session</local-command-stdout>" +
    "\n/model opus\n";
  const r = detectChatPrefix(c);
  assert(r?.origin.kind === "command", "multiple commands: kind is command");
  if (r?.origin.kind === "command") {
    assert(r.origin.commands.length === 2, "multiple commands: count is 2");
    eq(
      r.origin.commands[0],
      { name: "/model", stdout: "Set model to Sonnet 4.6 for this session" },
      "multiple commands: first command",
    );
    eq(r.origin.commands[1], { name: "/model", args: "opus" }, "multiple commands: second command");
  }
}

{
  const c =
    "<local-command-caveat>some claude meta</local-command-caveat>\n/foo\n";
  const r = detectChatPrefix(c);
  assert(r?.origin.kind === "command", "caveat stripped: kind is command");
  if (r?.origin.kind === "command") {
    eq(r.origin.commands, [{ name: "/foo" }], "caveat stripped: only the command survives");
  }
}

{
  const c = `<local-command-caveat>Caveat: stuff</local-command-caveat>
/model
<local-command-stdout>Set model to Sonnet 4.6 for this session</local-command-stdout>`;
  const r = detectChatPrefix(c);
  assert(r?.origin.kind === "command", "new format: kind is command");
  if (r?.origin.kind === "command") {
    eq(r.origin.commands.length, 1, "new format: one command");
    eq(
      r.origin.commands[0],
      { name: "/model", args: undefined, stdout: "Set model to Sonnet 4.6 for this session" },
      "new format: command parsed correctly",
    );
  }
  eq(r?.body, "", "new format: body is empty");
}

{
  const c = `<local-command-caveat>x</local-command-caveat>
/model
<local-command-stdout>Set model to Sonnet 4.6 for this session</local-command-stdout>
<local-command-caveat>y</local-command-caveat>
/add-dir
<local-command-stdout>Did not add a working directory.</local-command-stdout>`;
  const r = detectChatPrefix(c);
  assert(r?.origin.kind === "command", "stacked cmds: kind is command");
  if (r?.origin.kind === "command") {
    assert(r.origin.commands.length === 2, "stacked cmds: count is 2");
    eq(r.origin.commands[0].name, "/model", "stacked cmds: first name");
    eq(r.origin.commands[1].name, "/add-dir", "stacked cmds: second name");
    assert(
      (r.origin.commands[0].stdout ?? "").includes("Sonnet"),
      "stacked cmds: first stdout contains Sonnet",
    );
    assert(
      (r.origin.commands[1].stdout ?? "").includes("Did not"),
      "stacked cmds: second stdout contains Did not",
    );
  }
}

{
  const c = `<local-command-stdout>output</local-command-stdout>
No response requested.
/foo`;
  const r = detectChatPrefix(c);
  assert(r?.origin.kind === "command", "no-response noise: kind is command");
  if (r?.origin.kind === "command") {
    assert(
      r.origin.commands.some((cm) => cm.name === "/foo"),
      "no-response noise: /foo command survives",
    );
  }
}

// Orphan stdout (no /cmd line)
{
  const c = `<local-command-stdout>just output</local-command-stdout>`;
  const r = detectChatPrefix(c);
  assert(r?.origin.kind === "command", "orphan stdout: kind is command");
  if (r?.origin.kind === "command") {
    eq(
      r.origin.commands,
      [{ name: "local-command-stdout", stdout: "just output" }],
      "orphan stdout: rendered with wrapper tag",
    );
  }
}

{
  const r = detectChatPrefix("/home/foo/bar is a path");
  eq(r, null, "plain /path message returns null (no tags, not a cmd-only line)");
}

eq(
  detectChatPrefix("<command-name>/effort</command-name><command-message>effort</command-message><command-args>low</command-args>"),
  { origin: { kind: "command", commands: [{ name: "/effort", args: "low" }] }, body: "" },
  "current multi-tag command keeps its name and args",
);
console.log(`${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
