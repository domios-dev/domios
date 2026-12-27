import React from "react";
import { hasYoutubeMarkers, splitYoutubeMarkers, msg, t } from "@codeterm/chat-core";
import { DsText } from "../blocks/DsText";
import { LinkifiedText } from "../MarkdownLink";
import { YoutubeEmbedCard } from "../YoutubeEmbedCard";
import { ClipboardList, FileText, ListChecks } from "lucide-react";
import { extractPlanRefs, linkifyPlanRefs, type PlanRefLinkSegment } from "./planRefs";
import { canonicalMentions, type CanonicalMention } from "./canonicalMentions";
import { useChatBlockHost } from "../blocks/ChatBlockHost";
import { useLiveBinding } from "../blocks/liveBinding";
import { ReferenceChip } from "./ReferenceChip";
import { splitAttachedPunctuation } from "./attachedPunctuation";
import { hasEntityMarkers, splitEntityMarkers, type EntityRef } from "./entityMarkers";
import { EntityCard, EntityChip } from "../blocks/EntityCard";

export type PlanRefKind = PlanRefLinkSegment["targetKind"];
export type OpenPlan = (planId: string, focusId?: string, focusKind?: PlanRefKind) => void;
export interface ResolvedChatPlanRef {
  title: string;
  planTitle: string;
  taskTitle?: string;
  taskKey?: string;
  sectionTitle?: string;
  state: "resolved" | "archived" | "unowned" | "stale" | "missing" | "loading" | "unreachable" | "permission";
  rawLabel: string;
  fullRef: string;
}

interface Props {
  text: string;
  onOpenPlan?: OpenPlan;
  className?: string;
  resolvePlanRef?: (planId: string, targetId?: string, targetKind?: PlanRefKind) => ResolvedChatPlanRef | null;
}

const REF_LABEL: Record<PlanRefKind, string> = {
  plan: msg("Plan"),
  task: msg("Task"),
  section: msg("Section"),
};

function RefIcon({ kind, size = 12 }: { kind: PlanRefKind; size?: number }) {
  const Icon = kind === "task" ? ListChecks : kind === "section" ? FileText : ClipboardList;
  return <Icon size={size} strokeWidth={2} className="shrink-0" />;
}

function openRef(onOpenPlan: OpenPlan | undefined, seg: PlanRefLinkSegment) {
  onOpenPlan?.(seg.planId, seg.targetId, seg.targetKind);
}

/** Render plain text with CodeTerm plan/task/section mentions as clickable deep-links. */
function compactLabel(seg: PlanRefLinkSegment, resolved: ResolvedChatPlanRef | null): string {
  if (resolved?.title?.trim()) return resolved.title.trim();
  return resolved?.rawLabel ?? seg.targetId ?? seg.planId;
}

function fullRefLabel(seg: PlanRefLinkSegment): string {
  return seg.targetId ? `${seg.planId}/${seg.targetId}` : seg.planId;
}

function stateSuffix(state: ResolvedChatPlanRef["state"] | undefined): string {
  switch (state) {
    case "loading": return "Loading";
    case "archived": return "Archived";
    case "unowned": return "Workspace unavailable";
    case "stale": return "Stale reference";
    case "missing": return "Missing";
    case "unreachable": return "Unavailable";
    case "permission": return "Permission denied";
    default: return "";
  }
}

export function LinkedText(props: Props) {
  return <DsText text={props.text} renderText={(text) => <MentionLinkedText {...props} text={text} />} />;
}

function MentionLinkedText(props: Props) {
  if (hasEntityMarkers(props.text)) {
    return (
      <span style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
        {splitEntityMarkers(props.text).map((segment, index) => segment.kind === "entity"
          ? <EntityReference key={`entity:${segment.marker.start}`} entity={segment.marker} source={segment.marker.text}
            card={segment.marker.display === "card"} onOpenPlan={props.onOpenPlan} resolvePlanRef={props.resolvePlanRef} />
          : <YoutubeLinkedText key={`text:${index}`} {...props} text={segment.value} />)}
      </span>
    );
  }
  return <YoutubeLinkedText {...props} />;
}

/** A Team, plan, workspace or app marker: a card on its own line, a chip in a sentence; plan chips stay plan references. */
export function EntityReference({ entity, source, card, onOpenPlan, resolvePlanRef }: Pick<Props, "onOpenPlan" | "resolvePlanRef"> & { entity: EntityRef; source: string; card: boolean }) {
  const host = useChatBlockHost();
  const ref: EntityRef = { kind: entity.kind, id: entity.id, ...(entity.peer ? { peer: entity.peer } : {}) };
  if (card && host.entities) return <EntityCard entity={ref} source={source} />;
  if (ref.kind === "plan" && !ref.peer) return <PlanReference segment={{ kind: "plan_ref", value: source, planId: ref.id, targetKind: "plan" }} onOpenPlan={onOpenPlan} resolvePlanRef={resolvePlanRef} />;
  return <EntityChip entity={ref} />;
}

function YoutubeLinkedText(props: Props) {
  if (hasYoutubeMarkers(props.text)) {
    return (
      <span style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
        {splitYoutubeMarkers(props.text).map((segment, index) =>
          segment.kind === "youtube"
            ? <YoutubeEmbedCard key={`yt:${segment.marker.start}`} marker={segment.marker} />
            : <MentionOnlyLinkedText key={`text:${index}`} {...props} text={segment.value} />,
        )}
      </span>
    );
  }
  return <MentionOnlyLinkedText {...props} />;
}

function MentionOnlyLinkedText(props: Props) {
  const host = useChatBlockHost();
  // Without a mention host, task ids keep the plan-reference path that resolvePlanRef serves.
  const mentions = canonicalMentions(props.text).filter((mention) => mention.kind !== "task" || host.mentions);
  if (!mentions.length) return <PlainLinkedText {...props} />;
  const nodes: React.ReactNode[] = [];
  let cursor = 0;
  mentions.forEach((mention, index) => {
    nodes.push(<PlainLinkedText key={`text:${cursor}`} {...props} text={props.text.slice(cursor, mention.start)} />);
    const [attached] = splitAttachedPunctuation(props.text.slice(mention.end, mentions[index + 1]?.start));
    const chip = <MentionChip key={`mention:${mention.start}`} mention={mention} />;
    nodes.push(attached ? <NoBreakRun key={`mention:${mention.start}`}>{chip}{attached}</NoBreakRun> : chip);
    cursor = mention.end + attached.length;
  });
  nodes.push(<PlainLinkedText key={`text:${cursor}`} {...props} text={props.text.slice(cursor)} />);
  return <span style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{nodes}</span>;
}

function NoBreakRun({ children }: { children: React.ReactNode }) {
  return <span style={{ whiteSpace: "nowrap" }}>{children}</span>;
}

export function MentionChip({ mention }: { mention: CanonicalMention }) {
  const host = useChatBlockHost();
  const key = JSON.stringify([host.mentionTabId ?? "", mention.kind, mention.id]);
  const value = useLiveBinding(host.mentions?.binding, key, null);
  return <ReferenceChip kind={mention.kind} label={value?.title ?? mention.id} fullRef={mention.id}
    presentation={mention.kind === "tab" ? "mention" : "reference"}
    participant={value ? { ...value, avatar: host.mentions?.renderAvatar?.(value) } : undefined}
    planId={value?.planId} targetId={value?.targetId} disabled={!value || !!value.state} state={value?.state ?? (value ? "resolved" : "missing")}
    onOpen={() => host.mentions?.open(key)} />;
}

function PlainLinkedText({ text, onOpenPlan, className, resolvePlanRef }: Props) {
  const segments = linkifyPlanRefs(text);
  return (
    <span className={className} style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
      {segments.map((seg, i) => {
        if (seg.kind === "text") {
          const value = segments[i - 1] ? splitAttachedPunctuation(seg.value)[1] : seg.value;
          return <LinkifiedText key={i} text={value} />;
        }
        const next = segments[i + 1];
        const trailing = next?.kind === "text" ? splitAttachedPunctuation(next.value)[0] : "";
        const ref = <PlanReference segment={seg} onOpenPlan={onOpenPlan} resolvePlanRef={resolvePlanRef} />;
        return trailing ? <NoBreakRun key={i}>{ref}{trailing}</NoBreakRun> : <React.Fragment key={i}>{ref}</React.Fragment>;
      })}
    </span>
  );
}

export function PlanReference({ segment: seg, onOpenPlan, resolvePlanRef }: Pick<Props, "onOpenPlan" | "resolvePlanRef"> & { segment: PlanRefLinkSegment }) {
  const { entities, mentionTabId } = useChatBlockHost();
  // In a remote tab's chat a plan lives on that tab's machine; local plan resolution would name the wrong one.
  const remote = seg.targetKind === "plan" ? entities?.scope?.({ kind: "plan", id: seg.planId }, mentionTabId) : undefined;
  if (remote?.peer) return <EntityChip entity={remote} />;
  if (!onOpenPlan) return <>{seg.value}</>;
  const resolved = resolvePlanRef?.(seg.planId, seg.targetId, seg.targetKind) ?? null;
  const label = compactLabel(seg, resolved);
  const status = stateSuffix(resolved?.state);
  const disabled = resolved != null && resolved.state !== "resolved" && resolved.state !== "archived" && resolved.state !== "unowned";
  const fullRef = resolved?.fullRef ?? fullRefLabel(seg);
  return <ReferenceChip kind={seg.targetKind} label={label} fullRef={fullRef}
    status={status} disabled={disabled} state={resolved?.state ?? "loading"}
    planId={seg.planId} targetId={seg.targetId} onOpen={() => openRef(onOpenPlan, seg)} />;
}

export function PlanRefCards({
  text,
  onOpenPlan,
  resolvePlanRef,
}: {
  text: string;
  onOpenPlan?: OpenPlan;
  resolvePlanRef?: (planId: string, targetId?: string, targetKind?: PlanRefKind) => ResolvedChatPlanRef | null;
}) {
  const host = useChatBlockHost();
  const planCards = new Set(host.entities ? splitEntityMarkers(text).flatMap((segment) =>
    segment.kind === "entity" && segment.marker.kind === "plan" && segment.marker.display === "card" ? [segment.marker.id] : []) : []);
  // A plan the message already shows as a card needs no second chip below it.
  const remote = (planId: string) => !!host.entities?.scope?.({ kind: "plan", id: planId }, host.mentionTabId).peer;
  const refs = extractPlanRefs(text).filter((ref) => ref.targetKind !== "plan" || (!planCards.has(ref.planId) && !remote(ref.planId)));
  if (refs.length === 0) return null;
  return (
    <div className="mt-2 flex flex-wrap gap-1.5" data-testid="chat-plan-ref-cards">
      {refs.map((ref) => (
        (() => {
          const resolved = resolvePlanRef?.(ref.planId, ref.targetId, ref.targetKind) ?? null;
          const label = compactLabel(ref, resolved);
          const status = stateSuffix(resolved?.state);
          const disabled = !onOpenPlan || (resolved != null && resolved.state !== "resolved" && resolved.state !== "archived" && resolved.state !== "unowned");
          const fullRef = resolved?.fullRef ?? fullRefLabel(ref);
          return (
        <button
          key={`${ref.targetKind}:${ref.planId}:${ref.targetId ?? ""}`}
          type="button"
          data-testid={`chat-${ref.targetKind}-link`}
          data-ref-kind={ref.targetKind}
          data-target-id={ref.targetId}
          data-plan-id={ref.planId}
          data-ref-state={resolved?.state ?? "loading"}
          disabled={disabled}
          aria-label={`${t(REF_LABEL[ref.targetKind])} ${label}${status ? ` (${status})` : ""}. ${fullRef}`}
          title={status ? `${label} (${status})\n${fullRef}` : `${label}\n${fullRef}`}
          onClick={(e) => {
            e.stopPropagation();
            if (disabled) return;
            openRef(onOpenPlan, ref);
          }}
          onContextMenu={(e) => {
            e.preventDefault();
            void navigator.clipboard.writeText(fullRef);
          }}
          className="inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-md border px-2 py-1 text-xs transition-colors hover:brightness-110 disabled:cursor-default"
          style={{
            background: "color-mix(in srgb, var(--ct-accent, #58a6ff) 10%, transparent)",
            borderColor: "color-mix(in srgb, var(--ct-accent, #58a6ff) 30%, transparent)",
            color: "var(--ct-fg)",
          }}
        >
          <RefIcon kind={ref.targetKind} size={13} />
          <span className="shrink-0 font-medium" style={{ color: "var(--ct-accent, #58a6ff)" }}>
            {t(REF_LABEL[ref.targetKind])}
          </span>
          <span className="min-w-0 truncate font-mono" style={{ color: "var(--ct-muted-fg)" }}>
            {label}
          </span>
          {status && resolved?.state !== "unowned" && <span className="shrink-0 opacity-70">{status}</span>}
        </button>
          );
        })()
      ))}
    </div>
  );
}
