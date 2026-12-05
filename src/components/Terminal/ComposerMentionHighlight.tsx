import { useRef, type RefObject } from "react";
import { useComposerMirror } from "./ComposerCapsuleField";
import type { MentionDraft } from "./composerMentionTokens";
import { useChatBlockHost } from "../../../packages/chat-ui/src/blocks/ChatBlockHost";
import { useLiveBinding } from "../../../packages/chat-ui/src/blocks/liveBinding";
import { ReferenceChip } from "../../../packages/chat-ui/src/codeterm/ReferenceChip";

function DraftTaskChip({ id, tabId }: { id: string; tabId: string }) {
  const host = useChatBlockHost();
  const value = useLiveBinding(host.mentions?.binding, JSON.stringify([tabId, "task", id]), null);
  return <ReferenceChip kind="task" label={value?.title ?? id} fullRef={id} planId={value?.planId} targetId={value?.targetId}
    disabled={!value || !!value.state} state={value?.state ?? (value ? "resolved" : "missing")} />;
}

export function ComposerMentionHighlight({ draft, textarea, marginPx, tabId = "" }: { draft: MentionDraft; textarea: RefObject<HTMLTextAreaElement | null>; marginPx: number; tabId?: string }) {
  const mirror = useRef<HTMLDivElement>(null);
  useComposerMirror(textarea, mirror, draft.text);
  let cursor = 0;
  const content = draft.tokens.flatMap(token => {
    const text = draft.text.slice(cursor, token.start);
    cursor = token.end;
    if (token.kind === "task") return [text, <span key={token.start} style={{ position: "relative", whiteSpace: "pre-wrap" }}>
      {draft.text.slice(token.start, token.end)}
      <span inert style={{ position: "absolute", inset: 0, overflow: "hidden", background: "var(--ct-bg, #0d1117)", borderRadius: 6 }}>
        <DraftTaskChip id={token.id} tabId={tabId} />
      </span>
    </span>];
    return [text, <span key={token.start} style={{ background: "color-mix(in srgb, var(--ct-accent) 14%, transparent)", boxShadow: "0 0 0 2px color-mix(in srgb, var(--ct-accent) 14%, transparent)", borderRadius: 6 }}>{draft.text.slice(token.start, token.end)}</span>];
  });
  return <div ref={mirror} aria-hidden="true" data-testid="composer-mention-highlight" className="pointer-events-none absolute left-0 overflow-hidden"
    style={{ insetBlock: marginPx, color: "transparent" }}>
    {content}{draft.text.slice(cursor)}{draft.text.endsWith("\n") ? " " : ""}
  </div>;
}
