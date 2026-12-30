import { createContext, useCallback, useContext, useId, useLayoutEffect, useMemo, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { AnchoredPopoverVisibility } from "../shared/AnchoredPopover";
import { ChatStateJournalScope, ChatStateWriter, recordChatStateWrite } from "../../lib/chatStateJournal";

interface StatusMeta {
  attention?: boolean;
  label?: string;
  queued?: number;
  limit?: boolean;
  signIn?: boolean;
  signInCard?: boolean;
}

interface StatusScope {
  content: HTMLDivElement | null;
  signInContent: HTMLDivElement | null;
  hosted: boolean;
  popoverOpen: boolean;
  setPopoverOpen: (open: boolean) => void;
  setHosted: (hosted: boolean) => void;
  publish: (id: string, meta: StatusMeta | null) => void;
  entries: ReadonlyMap<string, StatusMeta>;
}

const ChatStatusContext = createContext<StatusScope | null>(null);

function useChatStatusState(): StatusScope {
  const journalTabId = useContext(ChatStateJournalScope);
  const [content] = useState(() => typeof document === "undefined" ? null : document.createElement("div"));
  const [signInContent] = useState(() => typeof document === "undefined" ? null : document.createElement("div"));
  const [hosted, setHosted] = useState(false);
  const [popoverOpen, setPopoverOpen] = useState(false);
  const [entries, setEntries] = useState<ReadonlyMap<string, StatusMeta>>(new Map());
  const publish = useCallback((id: string, meta: StatusMeta | null) => {
    setEntries(previous => {
      const prior = previous.get(id);
      if (meta == null ? !previous.has(id) : prior != null
        && prior.attention === meta.attention && prior.label === meta.label && prior.queued === meta.queued
        && prior.limit === meta.limit && prior.signIn === meta.signIn && prior.signInCard === meta.signInCard) {
        recordChatStateWrite(journalTabId, ChatStateWriter.StatusScope, false);
        return previous;
      }
      recordChatStateWrite(journalTabId, ChatStateWriter.StatusScope, true);
      const next = new Map(previous);
      if (meta) next.set(id, meta);
      else next.delete(id);
      return next;
    });
  }, [journalTabId]);
  return useMemo(() => ({ content, signInContent, hosted, setHosted, popoverOpen, setPopoverOpen, publish, entries }), [content, signInContent, hosted, popoverOpen, publish, entries]);
}

export function ChatStatusScope({ children }: { children: ReactNode }) {
  const value = useChatStatusState();
  return <ChatStatusContext.Provider value={value}>{children}</ChatStatusContext.Provider>;
}

export function useChatStatusScope() {
  return useContext(ChatStatusContext);
}

export function useChatStatusHosted(): boolean {
  return useChatStatusScope()?.hosted ?? false;
}

function useChatStatusContent({ attention, label, queued, limit, signIn, signInCard }: StatusMeta) {
  const scope = useChatStatusScope();
  const id = useId();
  const publish = scope?.publish;
  useLayoutEffect(() => {
    publish?.(id, { attention, label, queued, limit, signIn, signInCard });
    return () => publish?.(id, null);
  }, [publish, id, attention, label, queued, limit, signIn, signInCard]);
  return scope?.hosted ? signIn ? scope.signInContent : scope.content : null;
}

export function ChatStatusContent({ children, ...meta }: StatusMeta & { children: ReactNode }) {
  const target = useChatStatusContent(meta);
  const scope = useChatStatusScope();
  return target ? createPortal(meta.signIn ? children : <AnchoredPopoverVisibility visible={scope?.popoverOpen ?? false}>{children}</AnchoredPopoverVisibility>, target) : <>{children}</>;
}
