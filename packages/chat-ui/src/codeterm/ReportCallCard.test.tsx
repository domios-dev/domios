import assert from "node:assert/strict";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { Window } from "happy-dom";
import type { ToolEvent } from "@codeterm/chat-core";
import { ToolCallBubble } from "../ToolCallBubble";
import { CodetermActionCard } from "../toolcard/CodetermActionCard";

const window = new Window({ url: "http://localhost/report-call" });
for (const [name, value] of Object.entries({ window, document: window.document, navigator: window.navigator, HTMLElement: window.HTMLElement, Element: window.Element, Node: window.Node })) Object.defineProperty(globalThis, name, { configurable: true, value });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const host = document.createElement("div");
document.body.append(host);
const root = createRoot(host);
const report: ToolEvent = { id: "report-command", phase: "call", status: "success", kind: "command", summary: "domios agent report --from-pad result.md",
  detail: "domios agent report --from-pad result.md", message: { id: "report-command", type: "tool_call", content: "" } };
const body = "## Changes\nOpaque delivered result delta-81\nOpaque continuation epsilon-82";
try {
  await act(async () => root.render(<ToolCallBubble event={report} expanded={false} onToggle={() => {}} />));
  let card = host.querySelector<HTMLElement>('[data-testid="chat-report-call"]')!;
  assert.ok(card, "the command path uses the communication row without requiring a receipt");
  assert.equal(card.querySelector("summary")!.textContent!.trim(), "parent", "an unresolved report keeps its recipient without inventing body text");
  assert.equal(card.querySelector("summary")?.textContent?.includes("result.md"), false, "a pad path is not a report preview");
  assert.equal(card.querySelector("summary")?.textContent?.includes("Message"), false, "unknown report text has no invented preview");
  assert.equal(card.querySelector('summary [role="status"]'), null, "success has no check/status badge");
  assert.ok(card.querySelector(".lucide-arrow-up-right"));

  const accepted: ToolEvent = { ...report, id: "accepted-report", result: `  report_id       opaque-report-id\n  target_tab_id   peer1234\nCODETERM_RESOLVED_TEXT=${JSON.stringify(body)}` };
  await act(async () => root.render(<CodetermActionCard event={accepted} expanded={false} onToggle={() => {}} resolveTabName={ref => ref === "peer1234" ? "Opaque receiver" : undefined} />));
  card = host.querySelector<HTMLElement>('[data-testid="chat-report-call"]')!;
  assert.equal(card.getAttribute("aria-label"), "Report to Opaque receiver");
  assert.ok(card.querySelector("summary")?.textContent?.includes("Opaque delivered result delta-81"));
  await act(async () => card.querySelector<HTMLElement>('summary[aria-expanded="false"]')!.click());
  assert.ok(card.querySelector('[data-testid="chat-report-call-body"]')?.textContent?.includes("Opaque continuation epsilon-82"));

  const failed: ToolEvent = { ...report, id: "failed-report", status: "error", result: "Opaque refusal zeta-83" };
  const other: ToolEvent = { id: "ordinary-command", phase: "call", status: "success", kind: "command", summary: "git status", detail: "git status", message: { id: "ordinary-command", type: "tool_call", content: "" } };
  const run: ToolEvent = { ...other, id: "command-run", status: "error", toolRun: { toolName: "Bash", kind: "command", members: [other, failed],
    entries: [{ kind: "action", event: other }, { kind: "action", event: failed }], runningCount: 0, failedCount: 1, latestStatus: "error", errors: [failed] } };
  await act(async () => root.render(<ToolCallBubble event={run} expanded={true} onToggle={() => {}} />));
  await act(async () => host.querySelector<HTMLElement>('[data-member-id="failed-report"] button')!.click());
  assert.equal(host.querySelectorAll('[data-testid="chat-report-call"]').length, 1, "a report member has one quiet row inside the existing command run");
  card = host.querySelector<HTMLElement>('[data-testid="chat-report-call"]')!;
  assert.equal(card.querySelector('details[data-chat-disclosure][open]'), null, "a failed report member arrives closed");
  assert.ok(card.querySelector('summary [data-state="failed"]'), "the closed row keeps a visible failure marker");
  const marker = card.querySelector<HTMLButtonElement>('summary button[aria-haspopup="menu"]')!;
  assert.ok(marker.getAttribute("aria-label")?.includes("Needs attention"), "the failure marker has an accessible name");
  await act(async () => marker.click());
  assert.ok(document.querySelector('[role="note"]')?.textContent?.includes("Opaque refusal zeta-83"), "one tap reveals the refusal without opening the report");
  assert.equal(card.querySelector('summary[aria-expanded]')?.getAttribute("aria-expanded"), "false");
  await act(async () => marker.click());
  await act(async () => card.querySelector<HTMLElement>('summary[aria-expanded="false"]')!.click());
  assert.equal(card.querySelector('[role="alert"]')?.textContent, "Opaque refusal zeta-83");
} finally {
  await act(async () => root.unmount());
  host.remove();
}
