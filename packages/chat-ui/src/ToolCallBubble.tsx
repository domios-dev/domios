import { useReportPresentation } from "./codeterm/ReportPresentationScope";
import { isAgentReport, ReportCallCard } from "./codeterm/ReportCallCard";
import type { NormalizedChatMessage as ChatMessage, ToolEvent } from "@codeterm/chat-core";
import { askedQuestions, toolCommand, materializeToolEvent, planSteps, proposedPlan, toolImageResult } from "@codeterm/chat-core";
import { useState } from "react";
import { retainStreamedCommandShell } from "./toolPresentationState";
import type { PeerNameResolver, TabNameResolver } from "./codeterm/templates";
import type { OpenPlan, ResolvedChatPlanRef } from "./codeterm/LinkedText";
import { toolCommandShape } from "./codeterm/commandShape";
import { AgentActivityCard } from "./toolcard/AgentActivityCard";
import { CodetermActionCard, CodetermSentContent } from "./toolcard/CodetermActionCard";
import { isSend } from "./codeterm/templates";
import { CommandCard } from "./toolcard/CommandCard";
import { CommandGroupCard } from "./toolcard/CommandGroupCard";
import { EditCard } from "./toolcard/EditCard";
import { EditRunCard } from "./toolcard/EditRunCard";
import { FetchCard } from "./toolcard/FetchCard";
import { FileDiffCards } from "./toolcard/FileDiffCards";
import { GenericCard } from "./toolcard/GenericCard";
import { PlanCard } from "./toolcard/PlanCard";
import { QuestionCard } from "./toolcard/QuestionCard";
import { ReadCard } from "./toolcard/ReadCard";
import { RichResultCard } from "./toolcard/RichResultCard";
import { ToolImageResult } from "./toolcard/ToolImageResult";
import { SearchCard } from "./toolcard/SearchCard";
import { ProposedPlanCard } from "./toolcard/ProposedPlanCard";
import { TaskCard } from "./toolcard/TaskCard";
import { StreamedCommandDetail } from "./toolcard/StreamedCommandDetail";
import { ToolActivityStream, type RenderStreamAction } from "./toolcard/ToolActivityStream";
import { ToolRunCard } from "./toolcard/ToolRunCard";

type PlanFocusKind = "plan" | "task" | "section";

interface ToolCallBubbleProps {
  event?: ToolEvent;
  message?: ChatMessage;
  expanded: boolean;
  onToggle: (next: boolean) => void;
  resolveTabName?: TabNameResolver;
  resolvePeerName?: PeerNameResolver;
  onFocusTab?: (tabRef: string) => void;
  onOpenPlan?: OpenPlan;
  resolvePlanRef?: (planId: string, focusId?: string, focusKind?: PlanFocusKind) => ResolvedChatPlanRef | null;
  fontScale?: number;
  /** A selected stream member opens its hunks at once; a standalone diff card starts collapsed. */
  openDiffs?: boolean;
}

export function ToolCallBubble(props: ToolCallBubbleProps) {
  const event = props.event ?? (props.message ? materializeToolEvent(props.message) : null);
  const [retainCommandShell] = useState(() => event ? retainStreamedCommandShell(event) : false);
  const reportPresentation = useReportPresentation(event?.id);
  if (!event) return null;
  const communicationShape = toolCommandShape(event);
  if (communicationShape.kind === "codeterm" && isAgentReport(communicationShape.invocation) && !event.stream && !event.commandBatch && !event.toolRun) {
    if (reportPresentation.owned) return reportPresentation.inCommandRun
      ? <CommandCard event={event} expanded={props.expanded} onToggle={() => props.onToggle(!props.expanded)} /> : null;
    return <ReportCallCard event={event} invocation={communicationShape.invocation} resolveTabName={props.resolveTabName}
      onFocusTab={props.onFocusTab} onOpenPlan={props.onOpenPlan} resolvePlanRef={props.resolvePlanRef} fontScale={props.fontScale} />;
  }
  if (retainCommandShell && event.kind === "command" && !event.stream && !event.commandBatch && !event.toolRun) {
    const navigation = { resolveTabName: props.resolveTabName, resolvePeerName: props.resolvePeerName,
      onFocusTab: props.onFocusTab, onOpenPlan: props.onOpenPlan, resolvePlanRef: props.resolvePlanRef, fontScale: props.fontScale };
    const shape = toolCommandShape(event);
    const primaryContent = shape.kind === "codeterm" && isSend(shape.invocation)
      ? <CodetermSentContent event={event} invocation={shape.invocation} embedded {...navigation} /> : undefined;
    return <CommandCard event={event} expanded={props.expanded} onToggle={() => props.onToggle(!props.expanded)} primaryContent={primaryContent}>
      <StreamedCommandDetail event={event} {...navigation} />
    </CommandCard>;
  }
  if (communicationShape.kind === "codeterm" && isSend(communicationShape.invocation) && !event.stream && !event.commandBatch && !event.toolRun) {
    return <CodetermSentContent event={event} invocation={communicationShape.invocation} technicalCommand={toolCommand(event).command}
      resolveTabName={props.resolveTabName} resolvePeerName={props.resolvePeerName} onFocusTab={props.onFocusTab}
      onOpenPlan={props.onOpenPlan} resolvePlanRef={props.resolvePlanRef} fontScale={props.fontScale} />;
  }

  return <ToolCallBubbleContent {...props} event={event} />;
}

function ToolCallBubbleContent({
  event: suppliedEvent,
  message,
  expanded,
  onToggle,
  resolveTabName,
  resolvePeerName,
  onFocusTab,
  onOpenPlan,
  resolvePlanRef,
  fontScale,
  openDiffs = false,
}: ToolCallBubbleProps) {
  const event = suppliedEvent ?? (message ? materializeToolEvent(message) : null);
  if (!event) return null;
  const codetermProps = { resolveTabName, resolvePeerName, onFocusTab, onOpenPlan, resolvePlanRef, fontScale };
  const renderAction: RenderStreamAction = (member, memberExpanded, onMemberToggle) => (
    <ToolCallBubble event={member} expanded={memberExpanded} onToggle={onMemberToggle} openDiffs={memberExpanded} {...codetermProps} />
  );
  if (event.agents) return <AgentActivityCard event={event} expanded={expanded} onToggle={onToggle} renderAction={renderAction} />;
  if (event.toolRun?.kind === "image") return <ToolImageResult events={event.toolRun.members} />;
  if (!event.stream && !event.toolRun && toolImageResult(event)) return <ToolImageResult events={[event]} />;
  if (event.stream) return <ToolActivityStream event={event} expanded={expanded} onToggle={onToggle} renderAction={renderAction} />;
  if (event.toolRun) return <ToolRunCard event={event} expanded={expanded} onToggle={onToggle} renderAction={renderAction} />;

  if (event.editRun?.length) return <EditRunCard event={event} expanded={expanded} onToggle={onToggle} />;
  // A structured source diff is the truthful record of the edit, so it replaces the old/new-string card.
  if (event.fileDiffs?.length) return <FileDiffCards event={event} initiallyExpanded={openDiffs} />;

  const questions = askedQuestions(event);
  if (questions || (event.status === "pending" && event.message.toolName === "AskUserQuestion")) {
    return <QuestionCard event={event} questions={questions ?? []} expanded={expanded} onToggle={() => onToggle(!expanded)} />;
  }
  const steps = planSteps(event);
  if (steps) return <PlanCard event={event} steps={steps} expanded={expanded} onToggle={() => onToggle(!expanded)} />;

  const shape = event.kind === "command" || event.kind === "codeterm" ? toolCommandShape(event) : null;
  if (shape?.kind === "group") {
    return <CommandGroupCard event={event} rows={shape.rows} expanded={expanded} onToggle={onToggle} {...codetermProps} />;
  }
  const toggle = () => onToggle(!expanded);
  if (event.kind === "codeterm" || shape?.kind === "codeterm") {
    const invocation = shape?.kind === "codeterm" ? shape.invocation : undefined;
    return <CodetermActionCard event={event} invocation={invocation} expanded={expanded} onToggle={toggle} {...codetermProps} />;
  }
  if (shape?.kind === "read") return <ReadCard event={{ ...event, kind: "read" }} expanded={expanded} onToggle={toggle} />;
  if (shape?.kind === "search") return <SearchCard event={{ ...event, kind: "search" }} expanded={expanded} onToggle={toggle} />;

  const props = { event, expanded, onToggle: toggle };
  switch (event.kind) {
  case "command": return <CommandCard {...props} />;
  case "edit": return <EditCard {...props} />;
  case "read": return <ReadCard {...props} />;
  case "search": return <SearchCard {...props} />;
  case "task": return <TaskCard {...props} />;
  case "fetch": return <FetchCard {...props} />;
  case "web": return <RichResultCard {...props} />;
  case "generic": {
    const plan = proposedPlan(event);
    return plan ? <ProposedPlanCard {...props} plan={plan} /> : <GenericCard {...props} />;
  }
  default: return null;
  }
}
