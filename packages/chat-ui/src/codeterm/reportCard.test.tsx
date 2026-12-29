// Run: npx tsx packages/chat-ui/src/codeterm/reportCard.test.tsx
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { Window } from "happy-dom";
import { InboundReportCard, parseInboundReport } from "./InboundReportCard";
import { OutboundReportCard, type OutboundReportDescriptor } from "./OutboundReportCard";
import { parseDeliveredTaskOutcome, reportContentBody, reportOutcomeLine, reportVerdict, shortSha } from "./reportOutcome";

const window = new Window({ url: "http://localhost/" });
for (const [name, value] of Object.entries({ window, document: window.document, navigator: window.navigator, HTMLElement: window.HTMLElement, Element: window.Element, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { configurable: true, value });
}
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function assert(condition: unknown, label: string): asserts condition {
  if (!condition) throw new Error(label);
}

const REPORT_ID = "79c177b3-0d8d-43f3-a16f-7e9b9412a294";
const SHA = "f9606ded342df352987af64d4b47c02393b79c10";
const SUMMARY = "Both transcript REDs are closed and the lane tip is ready for integration.";

/** Exactly what the daemon delivers for a report whose task transition was
 *  refused: structured header, incident block, then the report itself. */
const DELIVERED_REJECTED = [
  "task: pl_chatui/task_transcript",
  "status: In Review",
  "branch: lane/chatui-transcript-authority-opus",
  `sha: ${SHA}`,
  "REPORT RECEIVED — TASK TRANSITION REJECTED",
  "The report itself was delivered and must not be resent.",
  "Owner action required: missing caller session id",
  "",
  SUMMARY,
].join("\n");
const DELIVERED_REJECTED_BODY = DELIVERED_REJECTED.split("\n").slice(4).join("\n");

async function mount(node: React.ReactElement) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(node));
  return { host, root };
}

async function openReport(card: Awaited<ReturnType<typeof mount>>) {
  const toggle = card.host.querySelector<HTMLElement>('summary[aria-expanded="false"]');
  assert(toggle, "outbound reports arrive collapsed");
  await act(async () => toggle.click());
}

async function main(): Promise<void> {
  // The delivered incident header is structured truth, not prose matching.
  const outcome = parseDeliveredTaskOutcome(parseInboundReport(DELIVERED_REJECTED).body);
  assert(outcome?.transitionRejected === true, "delivered rejection header was not recognised");
  assert(outcome?.persisted === false, "a refused transition was parsed as persisted");
  assert(outcome?.cause === "missing caller session id", `rejection cause was ${outcome?.cause}`);
  const ordinary = parseDeliveredTaskOutcome([
    "REPORT RECEIVED — TASK TRANSITION REJECTED",
    "The report was not persisted and the task is not in review.",
    "Cause: opaque-cause",
    "Worker next step: opaque-step",
    "",
    SUMMARY,
  ].join("\n"));
  assert(ordinary?.transitionRejected === true, "ordinary rejection header was not recognised");
  assert(ordinary?.cause === "opaque-cause", `ordinary rejection cause was ${ordinary?.cause}`);
  assert(ordinary?.reportOutcome === "transition_rejected", "ordinary rejection was classed as an incident");
  assert(outcome?.reportOutcome === "stale_binding_conflict", "an incident lost its incident class");
  assert(
    parseDeliveredTaskOutcome(`${SUMMARY}\nREPORT RECEIVED — TASK TRANSITION REJECTED`) === null,
    "quoted incident prose was misread as an incident header",
  );
  assert(
    reportContentBody(parseInboundReport(DELIVERED_REJECTED).body) === SUMMARY,
    "the report summary did not survive the incident header",
  );
  assert(shortSha(SHA) === "f9606ded3", `short sha was ${shortSha(SHA)}`);
  assert(reportVerdict("Done", null) === "Done", "a plain status lost its verdict");
  assert(
    reportVerdict("Done", { persisted: false, transitionRejected: true, cause: null })
      === "transition rejected",
    "a refused transition did not win the header verdict",
  );
  const blockProposal = {
    persisted: true,
    transitionRejected: false,
    cause: null,
    reportOutcome: "block_proposed" as const,
  };
  assert(reportVerdict("Blocked", blockProposal) === "Block proposed", "proposal verdict was hidden");
  assert(
    reportOutcomeLine(blockProposal)?.includes("status is unchanged"),
    "proposal card implied that the task had already moved to blocked",
  );

  // Inbound: one dense header row, then the summary — no repeated metadata rows.
  const inbound = await mount(
    <InboundReportCard
      message={{ id: "inbound-report", type: "user", content: DELIVERED_REJECTED }}
      sender="ChatUI fixer"
      expanded
      onToggle={() => {}}
      onFocusTab={() => {}}
      taskOutcome={{ persisted: false, transitionRejected: true, cause: "missing caller session id", reportOutcome: "stale_binding_conflict" }}
    />,
  );
  const card = inbound.host.querySelector('[data-testid="chat-inbound-report"]');
  assert(card, "inbound report card missing");
  assert(inbound.host.textContent?.includes("Report from ChatUI fixer"), "inbound header lost its sender");
  assert(inbound.host.textContent?.includes("task_transcript"), "inbound header lost its task");
  assert(inbound.host.textContent?.includes("transition rejected"), "inbound header lost its verdict");
  assert(inbound.host.textContent?.includes("f9606ded3"), "inbound header lost its short sha");
  assert(!inbound.host.textContent?.includes(SHA), "inbound header rendered the full sha");
  const definitions = [...inbound.host.querySelectorAll("dt")].map((node) => node.textContent);
  for (const repeated of ["task", "status", "branch", "sha"]) {
    assert(!definitions.includes(repeated), `expanded body repeated the header field "${repeated}"`);
  }
  assert(
    inbound.host.querySelector('[data-testid="chat-inbound-report-incident"]')?.textContent?.includes("missing caller session id"),
    "a rejected transition rendered an incident row for the user",
  );
  const inboundBody = inbound.host.querySelector('[data-testid="chat-inbound-report-body"]');
  assert(inboundBody?.textContent === SUMMARY, "the inbound card did not lead with the report summary");
  assert(inbound.host.querySelector('[data-testid="chat-inbound-report-diagnostics"]')?.textContent === DELIVERED_REJECTED_BODY, "the typed inbound card dropped the exact diagnostic");
  const showTab = [...inbound.host.querySelectorAll("button")].find((node) => node.textContent === "Open tab");
  assert(showTab, "inbound Show Tab action is not reachable");
  assert(
    inbound.host.querySelector('summary[aria-expanded="true"]'),
    "inbound disclosure control is not accessible",
  );
  await act(async () => inbound.root.unmount());
  inbound.host.remove();

  const deliveredDiagnostic = "REPORT NOT SENT\nreadiness checkout is gone\n\nThe report body is preserved verbatim.";
  const calmInbound = await mount(
    <InboundReportCard
      message={{ id: "inbound-unattached", type: "user", content: deliveredDiagnostic }}
      sender="ChatUI fixer"
      expanded
      onToggle={() => {}}
      taskOutcome={{ persisted: false, transitionRejected: false, cause: null, reportOutcome: "delivered_unattached" }}
    />,
  );
  assert(
    calmInbound.host.querySelector('[data-testid="chat-inbound-report-outcome"]')?.textContent
      === "Report delivered, not attached to a task",
    "delivered-unattached inbound report did not use the calm line",
  );
  assert(!calmInbound.host.querySelector('[data-testid="chat-inbound-report-incident"]'), "calm inbound report became an incident");
  assert(calmInbound.host.querySelector('[data-testid="chat-inbound-report"]')?.getAttribute("data-tool-status") === "success", "calm inbound report became an error card");
  assert(!calmInbound.host.querySelector('[data-testid="chat-inbound-report-body"]'), "calm inbound diagnostic leaked into the summary body");
  assert(calmInbound.host.textContent?.includes("readiness checkout is gone"), "unattached diagnostic was not preserved");
  await act(async () => calmInbound.root.unmount());
  calmInbound.host.remove();

  const structuralInbound = await mount(
    <InboundReportCard
      message={{ id: "inbound-structural", type: "user", content: "Planner evidence delivered" }}
      sender="Planner"
      expanded
      onToggle={() => {}}
      taskOutcome={{ persisted: false, transitionRejected: false, cause: null, reportOutcome: "structurally_not_attachable" }}
    />,
  );
  assert(!structuralInbound.host.querySelector('[data-testid="chat-inbound-report-outcome"]'), "structural report rendered a refusal line");
  assert(!structuralInbound.host.querySelector('[data-testid="chat-inbound-report-incident"]'), "structural report rendered an incident");
  assert(structuralInbound.host.querySelector('[data-testid="chat-inbound-report"]')?.getAttribute("data-tool-status") === "success", "structural report became an error card");
  await act(async () => structuralInbound.root.unmount());
  structuralInbound.host.remove();

  const structuralStatusInbound = await mount(
    <InboundReportCard
      message={{ id: "inbound-structural-status", type: "user", content: "status: Error\nPlanner evidence delivered" }}
      sender="Planner"
      expanded
      onToggle={() => {}}
      onFocusTab={() => {}}
      taskOutcome={{ persisted: false, transitionRejected: false, cause: null, reportOutcome: "structurally_not_attachable" }}
    />,
  );
  assert(structuralStatusInbound.host.querySelector('[data-testid="chat-inbound-report"]')?.getAttribute("data-tool-status") === "success", "structural status became an error card");
  assert(!structuralStatusInbound.host.textContent?.includes("transition rejected"), "structural status rendered a refusal verdict");
  await act(async () => structuralStatusInbound.root.unmount());
  structuralStatusInbound.host.remove();

  // Outbound: the same report, as its sender sees it, from structured truth
  // only — no transcript text, no delivery state, no screen scraping.
  const descriptor: OutboundReportDescriptor = {
    reportId: REPORT_ID,
    recipient: "Orchestrator",
    task: "pl_chatui/task_transcript",
    status: "In Review",
    sha: SHA,
    message: DELIVERED_REJECTED_BODY,
    taskOutcome: { persisted: false, transitionRejected: true, cause: "missing caller session id", reportOutcome: "stale_binding_conflict" },
  };
  const outbound = await mount(
    <OutboundReportCard report={descriptor} onFocusTab={() => {}} />,
  );
  await openReport(outbound);
  assert(
    outbound.host.querySelectorAll('[data-testid="chat-outbound-report"]').length === 1,
    "the sender rendered other than exactly one outbound report card",
  );
  assert(outbound.host.textContent?.includes("Report to Orchestrator"), "outbound header lost its recipient");
  assert(outbound.host.textContent?.includes("pl_chatui/task_transcript"), "outbound header lost its task");
  assert(outbound.host.textContent?.includes("transition rejected"), "outbound header lost its verdict");
  assert(outbound.host.textContent?.includes("f9606ded3"), "outbound header lost its short sha");
  assert(
    outbound.host.querySelector('[data-testid="chat-outbound-report-incident"]')?.textContent?.includes("missing caller session id"),
    "a rejected transition rendered an outbound incident row for the user",
  );
  assert(
    outbound.host.querySelector('[data-testid="chat-outbound-report-body"]')?.textContent === SUMMARY,
    "the outbound card did not lead with the report summary",
  );
  assert(outbound.host.querySelector('[data-testid="chat-outbound-report-diagnostics"]')?.textContent === DELIVERED_REJECTED_BODY, "the typed outbound card dropped the exact diagnostic");
  assert(
    [...outbound.host.querySelectorAll("button")].some((node) => node.textContent === "Open tab"),
    "outbound Show Tab action is not reachable",
  );
  const outboundDisclosure = outbound.host.querySelector('summary[aria-expanded="true"]') as HTMLButtonElement | null;
  assert(outboundDisclosure, "outbound disclosure control is not accessible");
  await act(async () => outboundDisclosure.click());
  assert(
    outbound.host.querySelector('summary[aria-expanded="false"]'),
    "outbound disclosure did not collapse",
  );
  assert(
    outbound.host.querySelector('[data-testid="chat-outbound-report"]'),
    "a collapsed outbound report card disappeared",
  );
  assert(
    outbound.host.querySelector('summary [data-state="failed"]'),
    "a collapsed outbound card must retain its visible failure marker",
  );
  const marker = outbound.host.querySelector<HTMLButtonElement>('summary button[aria-haspopup="menu"]')!;
  assert(marker.getAttribute("aria-label")?.includes("Needs attention"), "the collapsed failure marker needs an accessible name");
  await act(async () => marker.click());
  assert(document.querySelector('[role="note"]')?.textContent?.includes("missing caller session id"), "one tap must reveal the rejection reason");
  assert(outbound.host.querySelector('summary[aria-expanded="false"]'), "reading the reason must leave the report collapsed");
  await act(async () => marker.click());
  await act(async () => outbound.root.unmount());
  outbound.host.remove();

  const calmOutbound = await mount(
    <OutboundReportCard
      report={{
        ...descriptor,
        reportId: "f0e2c1d3-7b4a-4c9e-8f10-2a6d5b7c9e01",
        message: deliveredDiagnostic,
        taskOutcome: { persisted: false, transitionRejected: false, cause: null, reportOutcome: "delivered_unattached" },
      }}
    />,
  );
  await openReport(calmOutbound);
  assert(calmOutbound.host.querySelector('[data-testid="chat-outbound-report-outcome"]')?.textContent === "Report delivered, not attached to a task", "delivered-unattached outbound report did not use the calm line");
  assert(!calmOutbound.host.querySelector('[data-testid="chat-outbound-report-incident"]'), "calm outbound report became an incident");
  assert(calmOutbound.host.querySelector('[data-testid="chat-outbound-report"]')?.getAttribute("data-tool-status") === "success", "calm outbound report became an error card");
  assert(!calmOutbound.host.querySelector('[data-testid="chat-outbound-report-body"]'), "calm outbound diagnostic leaked into the summary body");
  assert(calmOutbound.host.textContent?.includes("readiness checkout is gone"), "outbound diagnostic was not preserved");
  await act(async () => calmOutbound.root.unmount());
  calmOutbound.host.remove();

  const structuralOutbound = await mount(
    <OutboundReportCard
      report={{
        ...descriptor,
        reportId: "c2d3e4f5-6a7b-48c9-8d0e-1f2a3b4c5d67",
        status: "Error",
        message: "Planner evidence delivered",
        taskOutcome: { persisted: false, transitionRejected: false, cause: null, reportOutcome: "structurally_not_attachable" },
      }}
    />,
  );
  await openReport(structuralOutbound);
  assert(!structuralOutbound.host.querySelector('[data-testid="chat-outbound-report-outcome"]'), "structural outbound report rendered a refusal line");
  assert(!structuralOutbound.host.querySelector('[data-testid="chat-outbound-report-incident"]'), "structural outbound report rendered an incident");
  assert(structuralOutbound.host.querySelector('[data-testid="chat-outbound-report"]')?.getAttribute("data-tool-status") === "success", "structural outbound report became an error card");
  assert(!structuralOutbound.host.textContent?.includes("Error"), "structural outbound report exposed an alarming status");
  await act(async () => structuralOutbound.root.unmount());
  structuralOutbound.host.remove();

  // A persisted report keeps its own status as the verdict on both sides.
  const persisted = await mount(
    <OutboundReportCard
      report={{
        ...descriptor,
        reportId: "5f1c0f1e-1f2a-4c1a-9f31-2b7b6f2f0c11",
        status: "Done",
        taskOutcome: { persisted: true, transitionRejected: false, cause: null, reportOutcome: null },
      }}
    />,
  );
  await openReport(persisted);
  assert(persisted.host.textContent?.includes("Done"), "a persisted report lost its status verdict");
  assert(
    !persisted.host.querySelector('[data-testid="chat-outbound-report-incident"]'),
    "a persisted report invented an incident row",
  );
  await act(async () => persisted.root.unmount());
  persisted.host.remove();

  const narrowUpdate = await mount(<OutboundReportCard report={{ ...descriptor, reportId: "quiet-update", recipient: "Elgar", task: null, status: "Partial", sha: null, message: "Progress note", taskOutcome: null }} onFocusTab={() => {}} />);
  const updateToggle = narrowUpdate.host.querySelector<HTMLElement>('summary[aria-expanded="false"]');
  assert(updateToggle?.textContent?.includes("Elgar"), "report row retains the recipient");
  assert(!updateToggle.textContent?.includes("Partial"), "status belongs to Details");
  assert(!narrowUpdate.host.querySelector('[data-testid="inbound-show-tab"]'), "tab action waits for expansion");
  await act(async () => updateToggle.click());
  assert(narrowUpdate.host.querySelector('[data-testid="inbound-show-tab"]'), "expanded row exposes Open tab");
  assert(narrowUpdate.host.textContent?.includes("Partial"), "expanded Details retain the report status");
  await act(async () => narrowUpdate.root.unmount());
  narrowUpdate.host.remove();

  console.log("PASS report cards: one dense header row, summary first, rejection truth on both sides");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
