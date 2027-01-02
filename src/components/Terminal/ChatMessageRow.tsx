import { memo, useCallback, useContext, useMemo, useRef, useState, useSyncExternalStore, type MouseEvent, type ReactNode } from "react";
import { ChatStateJournalScope, ChatStateWriter, recordChatStateWrite } from "../../lib/chatStateJournal";
import { createRowMenuOwner, MessageMarkerErrorContext, MessageMarkerFactsContext, mergeMessageMenu, mergeMessageMarkers, MessageMenuBridgeProvider, MessagePartsContext, useChatBlockHost, useLiveBinding, type ChatCardMenuItem, type MessageMenuBridge, type MessageMarkerState, type MessagePart, messageTimeLabels } from "@codeterm/chat-ui";
import { chatMessageAccessibleName } from "./chatMessageAccessibleName";
import type { ClipMessage } from "@codeterm/chat-core";
import { MessageActionsDot, messageMenuItems, type DotSide, type MessageMenuActions } from "./MessageActionsMenu";
import { useMessageActionScope } from "./useMessageActionScope";
import { useMessageTouch } from "./useMessageTouch";

export interface MessageRowHandlers {
  clipFor: (id: string) => ClipMessage | null;
  partsFor: (id: string) => readonly MessagePart[];
  selectedFor: (id: string) => boolean;
  cursorFor: (id: string) => boolean;
  joinNextFor: (id: string) => boolean;
  select: (id: string) => void;
  rowMouseDown: (id: string, event: MouseEvent<HTMLElement>) => void;
  toggle: (id: string) => void;
  range: (from: string, to: string, start: boolean) => void;
  endRange: () => void;
  quote: (clip: ClipMessage) => void;
  ask: (clip: ClipMessage) => void;
}

const TIME_ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;

function useMessageRowLabel(type: string, content: string, label?: string) {
  const { mentions, mentionTabId } = useChatBlockHost();
  const { source, initial } = useMemo(() => {
    let hasTabReferences = false;
    const read = () => label ?? chatMessageAccessibleName(type, content, id => {
      hasTabReferences = true;
      return mentions?.binding.read(JSON.stringify([mentionTabId ?? "", "tab", id]))?.title;
    });
    const initial = read();
    const source = hasTabReferences && mentions ? { read, subscribe: mentions.binding.subscribe, refresh: () => {} } : undefined;
    return { initial, source };
  }, [type, content, label, mentions, mentionTabId]);
  const live = useLiveBinding(source, "", initial);
  return source ? live : initial;
}

function Gutter({ side, children }: { side: DotSide; children?: ReactNode }) {
  return <div className="ct-msg-gutter" data-side={side} data-message-gutter="">{children}</div>;
}

export const ChatMessageRow = memo(function ChatMessageRow({ msg, timestamp, deliveryState, marker: sourceMarker, markerActions = [], sourceOrdinal, ariaLabel, selected, joinNext, selecting, cursor, handlers, onDelete, onForkFromHere, onRevertToHere, children }: {
  msg: { id: string; type: string; content?: string; sourceMessageId?: string; presentationKey?: string; toolFlowId?: string | null };
  timestamp?: number;
  deliveryState?: string;
  marker?: MessageMarkerState;
  markerActions?: readonly ChatCardMenuItem[];
  sourceOrdinal?: number;
  ariaLabel?: string;
  selected: boolean;
  joinNext: boolean;
  selecting: boolean;
  cursor: boolean;
  handlers: MessageRowHandlers;
  children: ReactNode;
  onDelete?: () => void;
  onForkFromHere?: () => void;
  onRevertToHere?: () => void;
}) {
  const rowRef = useRef<HTMLDivElement>(null);
  const [localError, setLocalError] = useState<string | null>(null);
  const [contentMarker, setContentMarker] = useState<MessageMarkerState>();
  const journalTabId = useContext(ChatStateJournalScope);
  const publishContentMarker = useCallback((next: MessageMarkerState | undefined) => setContentMarker(previous => {
    recordChatStateWrite(journalTabId, ChatStateWriter.Marker, !Object.is(previous, next));
    return next;
  }), [journalTabId]);
  const marker = mergeMessageMarkers(mergeMessageMarkers(sourceMarker, contentMarker), localError ? { state: "failed", label: localError } : undefined);
  const rowLabel = useMessageRowLabel(msg.type, msg.content ?? "", ariaLabel);
  const [hot, setHot] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [touchMenu, setTouchMenu] = useState(false);
  const [partId, setPartId] = useState<string | null>(null);
  const [whole, setWhole] = useMessageActionScope();
  const parts = handlers.partsFor(msg.id);
  const targetId = whole ? msg.id : partId && parts.some((part) => part.id === partId) ? partId : parts[0]?.id ?? msg.id;
  const fullClip = menuOpen ? handlers.clipFor(msg.id) : null;
  const side: DotSide = "end";
  const clip = menuOpen ? targetId === msg.id ? fullClip : handlers.clipFor(targetId) : null;
  const actions = useMemo<MessageMenuActions>(() => ({
    delete: onDelete,
    quote: handlers.quote,
    ask: handlers.ask,
    select: () => handlers.select(targetId),
    fork: onForkFromHere,
    revert: onRevertToHere,
  }), [handlers, targetId, onDelete, onForkFromHere, onRevertToHere]);
  const [cardOwner] = useState(createRowMenuOwner);
  const menuBridge = useMemo<MessageMenuBridge>(() => ({
    marker,
    owner: cardOwner,
    messageItems: () => {
      const target = handlers.clipFor(targetId);
      return mergeMessageMenu(target ? messageMenuItems(target, actions, { touch: true }) : [], markerActions);
    },
  }), [cardOwner, handlers, targetId, actions, marker, markerActions]);
  const cardMenuShown = useSyncExternalStore(cardOwner.subscribe, () => cardOwner.current() !== null);
  useMessageTouch(rowRef, {
    selecting,
    open: (id) => {
      setPartId(id);
      const ownerTrigger = cardMenuShown ? rowRef.current?.querySelector<HTMLButtonElement>("[data-message-menu-trigger]") : null;
      if (ownerTrigger) { ownerTrigger.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", code: "ArrowDown", bubbles: true, cancelable: true })); return; }
      setTouchMenu(true); setMenuOpen(true);
    },
    toggle: handlers.toggle,
    range: handlers.range,
    endRange: handlers.endRange,
  });

  const onOpenChange = (open: boolean) => {
    setMenuOpen(open);
    if (!open) setTouchMenu(false);
    if (!open) setHot(rowRef.current?.matches(":hover, :focus-within") ?? false);
  };

  // Markdown parts read this context, so it changes only with what they draw; handlers renew on selection change.
  const partsSource = msg.type === "assistant" ? msg.content ?? "" : null;
  const selectingParts = selecting && parts.length > 1;
  const preview = menuOpen && !whole && parts.length > 1 ? targetId : null;
  const partsContext = useMemo(() => partsSource === null ? null : {
    id: msg.id, source: partsSource, selecting: selectingParts,
    selected: handlers.selectedFor, joinNext: handlers.joinNextFor, cursor: handlers.cursorFor, preview,
  }, [msg.id, partsSource, selectingParts, handlers, preview]);

  const time = timestamp == null || (!hot && !menuOpen) ? null : messageTimeLabels(timestamp, { timeZone: TIME_ZONE, now: Date.now() });
  const dot = !cardMenuShown && (!selecting || menuOpen) ? (
    <MessageActionsDot marker={marker} extraItems={markerActions} metadata={time ? { ...time, sender: fullClip?.author, deliveryState } : undefined} touch={touchMenu} whole={whole} hasParts={parts.length > 1} onScopeChange={setWhole} clip={clip} side={side} open={menuOpen} onOpenChange={onOpenChange} actions={actions} />
  ) : null;

  return (
    <div
      ref={rowRef}
      data-testid="chat-message"
      data-message-role={msg.type}
      data-message-id={msg.id}
      data-source-message-id={msg.sourceMessageId ?? msg.id}
      data-presentation-key={msg.presentationKey}
      data-source-message-ordinal={sourceOrdinal}
      data-selected={selected || undefined}
      data-join-next={(selected && joinNext) || undefined}
      data-selecting={selecting || undefined}
      data-has-parts={parts.length > 1 || undefined}
      data-actions-open={menuOpen || undefined}
      data-marker-state={msg.type === "assistant" ? undefined : marker?.state}
      data-normal-waiting={marker?.state === "waiting" || undefined}
      data-preview-whole={menuOpen && (whole || parts.length <= 1) || undefined}
      role="article"
      aria-label={rowLabel}
      aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown Shift+ArrowUp Shift+ArrowDown Space"
      tabIndex={cursor ? 0 : -1}
      className="ct-msg-row"
      onPointerEnter={(event) => { if (event.pointerType === "mouse") setHot(true); }}
      onPointerLeave={() => { if (!menuOpen) setHot(false); }}
      onMouseMove={(event) => {
        if (menuOpen) return;
        const elements = Array.from(event.currentTarget.querySelectorAll<HTMLElement>("[data-message-part-id]"));
        const part = elements.find((element) => {
          const rect = element.getBoundingClientRect();
          return event.clientY >= rect.top && event.clientY <= rect.bottom;
        });
        if (part) {
          setPartId(part.dataset.messagePartId ?? null);
        }
      }}
      onFocus={(event) => {
        if (!menuOpen) {
          const part = (event.target as HTMLElement).closest<HTMLElement>("[data-message-part-id]");
          if (part) {
            setPartId(part.dataset.messagePartId ?? null);
          } else if (event.target === event.currentTarget) {
            setPartId(null);
          }
        }
        setHot(true);
      }}
      onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setHot(false); }}
      onContextMenu={onDelete ? (event) => {
        event.preventDefault(); setPartId(null); setHot(true);
        const ownerTrigger = cardMenuShown ? rowRef.current?.querySelector<HTMLButtonElement>("[data-message-menu-trigger]") : null;
        if (ownerTrigger) ownerTrigger.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", code: "ArrowDown", bubbles: true, cancelable: true })); else setMenuOpen(true);
      } : undefined}
      onKeyDown={(event) => {
        if (onDelete && selected && event.code === "Delete" && event.target === event.currentTarget
          && !event.altKey && !event.ctrlKey && !event.metaKey) {
          event.preventDefault(); event.stopPropagation(); onDelete();
        }
      }}
      onMouseDown={(event) => handlers.rowMouseDown(msg.id, event)}
    >
      <Gutter side="start" />
      <span className="sr-only" role="status" aria-live="polite">{marker?.label}</span>
      <Gutter side="end">
        {dot}
        {selecting && parts.length <= 1 && <span aria-hidden="true" className="ct-msg-bead" data-selected={selected || undefined} />}
        {selecting && parts.length <= 1 && selected && joinNext && <span aria-hidden="true" className="ct-msg-thread" />}
      </Gutter>
      <MessagePartsContext.Provider value={partsContext}><MessageMenuBridgeProvider value={menuBridge}><MessageMarkerErrorContext.Provider value={setLocalError}><MessageMarkerFactsContext.Provider value={publishContentMarker}>{children}</MessageMarkerFactsContext.Provider></MessageMarkerErrorContext.Provider></MessageMenuBridgeProvider></MessagePartsContext.Provider>
    </div>
  );
});
