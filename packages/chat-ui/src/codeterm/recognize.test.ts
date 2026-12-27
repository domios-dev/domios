import { COMMAND_PATHS, type CommandPathNode } from "./commandPaths";
import { commandShape, commandRowLabel } from "./commandShape";
import { sentInvocation } from "./sentInvocation";
import { recognize } from "./recognize";

let passed = 0,
  failed = 0;
function eq(actual: unknown, expected: unknown, name: string) {
  const a = JSON.stringify(actual),
    e = JSON.stringify(expected);
  if (a === e) {
    passed++;
    console.log(`  ✓ ${name}`);
  } else {
    failed++;
    console.error(`  ✗ ${name}: expected ${e}, got ${a}`);
  }
}
function ok(c: boolean, name: string) {
  eq(c, true, name);
}

console.log("\n--- recognize ---\n");

for (const binary of ["domios", "codeterm", "domios.exe", "codeterm.exe"]) {
  const invocation = recognize(`${binary} tab get-text --tab opaque-tab`);
  eq(invocation?.path, ["tab", "get-text"], `${binary} dispatch path`);
  eq(invocation?.flags, { tab: "opaque-tab" }, `${binary} dispatch flags`);
}
const primaryGroup = commandShape("domios tab list | tail -1");
ok(primaryGroup.kind === "group", "primary command keeps pipeline presentation");
if (primaryGroup.kind === "group") {
  eq(commandRowLabel(primaryGroup.rows[0]), "domios tab list", "command rows use primary name");
}
eq(sentInvocation("opaque-tab", "opaque-body").raw, "domios send --tab opaque-tab", "routed message command uses primary name");

const inv = recognize('codeterm send --tab bda0e267 "Понял, буду"');
eq(inv?.path, ["send"], "send path");
eq(inv?.flags.tab, "bda0e267", "send --tab flag");
eq(inv?.positionals, ["Понял, буду"], "send positional payload");

eq(recognize('codeterm agent spawn claude --task "go"')?.path, ["agent", "spawn"], "agent spawn path");
eq(recognize("CODETERM_API_PORT=7686 codeterm tab list")?.path, ["tab", "list"], "env-prefix stripped");
eq(recognize("cd frontend && codeterm agent report")?.path, ["agent", "report"], "cd-prefix chain strips to codeterm segment");
const pipedReport = 'cd /d/Developer/codeterm\ncodeterm agent report --status in_review --sha abc123 "done" 2>&1 | tail -3';
ok(recognize(pipedReport) === null, "a CodeTerm action piped into another command is not one action");
const pipedShape = commandShape(pipedReport);
eq(pipedShape.kind === "group" ? pipedShape.rows.map((row) => row.role) : pipedShape.kind, ["command", "codeterm", "command"], "piped report groups its segments");
eq(pipedShape.kind === "group" && pipedShape.rows[1].role === "codeterm" ? pipedShape.rows[1].invocation.path : null, ["agent", "report"], "piped report keeps its CodeTerm invocation");
eq(recognize("ignored", ["pwsh.exe", "-NoProfile", "-Command", "codeterm docs API"])?.path, ["docs"], "launcher argv unwraps to the CodeTerm action");
ok(recognize('codeterm send --tab x "unterminated') === null, "an unparseable command is never recognized");
eq(recognize("Set-Location 'D:\\Developer\\codeterm'; codeterm docs ORCHESTRATION")?.path, ["docs"], "PowerShell statement chain");
eq(
  recognize("env -u CODETERM_API_TOKEN CODETERM_API_PORT=7686 codeterm plan state pl_1")?.path,
  ["plan", "state"],
  "env wrapper stripped",
);
ok(recognize("~/.codeterm/bin/codeterm mem search foo") !== null, "abs path binary recognized");
ok(recognize("ls -la") === null, "non-codeterm → null");
ok(recognize("runner opaque-input\n\ncodeterm agent spawn --help") === null, "mixed batch keeps its command presentation");
ok(recognize("codeterm agent spawn --help\nrunner opaque-input") === null, "trailing batch command remains visible");
ok(recognize("codeterm docs API\ncodeterm docs CONFIG") === null, "multiple CodeTerm actions remain a batch");
eq(recognize("$env:OPAQUE = 'value'; codeterm docs API")?.path, ["docs"], "standalone environment setup preserves the action");
ok(recognize('echo hi | codeterm send "x"') === null, "buried after pipe → null");
ok(recognize("codeterm-dev tab list") !== null, "codeterm-dev recognized");
ok(recognize("codeterm tabs") === null, "legacy tabs command stays unknown");
ok(recognize("codeterm tabs list") === null, "legacy tabs list stays unknown");
eq(recognize("codeterm cron list --json")?.path, ["cron", "list"], "known depth-2 subcommand");
eq(recognize("codeterm agent spawn claude")?.positionals, ["claude"], "trailing word stays positional");
eq(recognize("codeterm tab get-text --tab abc")?.path, ["tab", "get-text"], "tab get-text path");
eq(recognize("codeterm plan task update task_1 --status done")?.path, ["plan", "task", "update"], "depth-3 plan path");
eq(recognize("codeterm spec link add pl_1 --spec sp_1")?.path, ["spec", "link", "add"], "depth-3 spec path");

console.log("\n--- templates ---\n");
import { describeAction, renderTemplate } from "./templates";

for (const action of ["update", "close"]) {
  for (const task of ["task_opaque123", "opaque-handle", "COD-1879"]) {
    const invocation = recognize(`domios plan task ${action} pl_opaque ${task}`)!;
    eq(describeAction(invocation).object, task, `${action} names ${task}`);
    const shorthand = recognize(`domios plan task ${action} ${task} --${action === "close" ? "result" : "body"} "mentions task_foreign"`)!;
    eq(describeAction(shorthand).object, task, `${action} shorthand names its target before body references`);
  }
}
eq(describeAction(recognize('domios plan task update pl_opaque task_123 --name "Revised task"')!).object, "Revised task", "task edit uses explicit name");
eq(describeAction(recognize('domios plan task add pl_opaque --name "Added task"')!).object, "Added task", "task add uses explicit name");
eq(describeAction(recognize("domios plan task add pl_opaque")!).object, "New task", "task add without a name keeps creation label");

const sent = recognize('codeterm send --tab bda0e267 "hi there"')!;
eq(renderTemplate(sent).title, "Sent to tab bda0e267", "send title");
eq(renderTemplate(sent, "OK (sent)").status, { ok: true, kind: "sent", label: "sent" }, "send status from result");
eq(renderTemplate(sent, "OK (pending)").status, { ok: false, kind: "pending", label: "pending", pending: true }, "pending send status is not delivered");
eq(renderTemplate(sent, "OK (written; submit unconfirmed)").status, { ok: false, kind: "submit_unconfirmed", label: "submit_unconfirmed", pending: true }, "written unconfirmed send is not delivered");

const sendAlias = recognize('codeterm send --tab keats "Привет от send"')!;
eq(renderTemplate(sendAlias).title, "Sent to tab keats", "send title from renamed command");
eq(renderTemplate(sendAlias, "OK").status, undefined, "generic OK does not prove delivery");

const resolveName = (ref: string) => (ref.slice(0, 8) === "45509574" ? "qa-lat" : undefined);
const sentResolvable = recognize('codeterm send --tab 45509574 "yo"')!;
eq(renderTemplate(sentResolvable, undefined, resolveName).title, "Sent to qa-lat", "send title resolves Tab id to tab name");
eq(renderTemplate(sentResolvable).title, "Sent to tab 45509574", "send title keeps id when no resolver");
const sentUnknown = recognize('codeterm send --tab deadbeef "yo"')!;
eq(renderTemplate(sentUnknown, undefined, resolveName).title, "Sent to tab deadbeef", "send title falls back to id when unresolved");

const spawn = recognize('codeterm agent spawn claude --task "do x" --workspace ws1')!;
eq(renderTemplate(spawn).title, "Spawned claude", "agent spawn title");
const close = recognize("codeterm tab close tab_8f1e2d")!;
eq(describeAction(close, undefined, (ref) => (ref === "tab_8f1e2d" ? "Research board" : undefined)).lead, "tab close", "tab close action lead");
eq(describeAction(close, undefined, (ref) => (ref === "tab_8f1e2d" ? "Research board" : undefined)).object, "Research board (tab_8f1e2d)", "tab close object includes closed id");
eq(describeAction(close).object, "tab tab_8f1e2d", "tab close fallback object uses raw id");

eq(renderTemplate(recognize("codeterm cron list --json")!).title, "cron list", "unknown → fallback title");

console.log("\n--- template paths ⊆ manifest ---\n");
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { TEMPLATE_PATHS } from "./template-paths";

const manifestPath = fileURLToPath(new URL("../../../../generated/cli/cli-manifest.json", import.meta.url));
const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));

function resolve(node: any, path: string[]): boolean {
  let cur = node;
  for (const seg of path) {
    cur = (cur.subcommands ?? []).find(
      (c: any) => c.name === seg || (c.aliases ?? []).includes(seg),
    );
    if (!cur) return false;
  }
  return true;
}

function manifestTree(node: any): CommandPathNode {
  return Object.fromEntries((node.subcommands ?? []).flatMap((child: any) => {
    const branch = manifestTree(child);
    return [[child.name, branch], ...(child.aliases ?? []).map((alias: string) => [alias, branch])];
  }));
}

eq(COMMAND_PATHS, manifestTree(manifest), "recognizer command tree matches manifest");

for (const path of TEMPLATE_PATHS) {
  ok(resolve(manifest, path), `template path exists in manifest: ${path.join(" ")}`);
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
