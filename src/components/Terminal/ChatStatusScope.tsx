import { createContext, useCallback, useContext, useId, useLayoutEffect, useMemo, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

interface StatusMeta {
  attention?: boolean;
  label?: string;
  queued?: number;
  limit?: boolean;
}

interface StatusScope {
  content: HTMLDivElement | null;
  hosted: boolean;
  setHosted: (hosted: boolean) => void;
  publish: (id: string, meta: StatusMeta | null) => void;
  entries: ReadonlyMap<string, StatusMeta>;
}

const ChatStatusContext = createContext<StatusScope | null>(null);

function useChatStatusState(): StatusScope {
  const [content] = useState(() => typeof document === "undefined" ? null : document.createElement("div"));
  const [hosted, setHosted] = useState(false);
  const [entries, setEntries] = useState<ReadonlyMap<string, StatusMeta>>(new Map());
  const publish = useCallback((id: string, meta: StatusMeta | null) => {
    setEntries(previous => {
      const next = new Map(previous);
      if (meta) next.set(id, meta);
      else next.delete(id);
      return next;
    });
  }, []);
  return useMemo(() => ({ content, hosted, setHosted, publish, entries }), [content, hosted, publish, entries]);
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

function useChatStatusContent({ attention, label, queued, limit }: StatusMeta) {
  const scope = useChatStatusScope();
  const id = useId();
  const publish = scope?.publish;
  useLayoutEffect(() => {
    publish?.(id, { attention, label, queued, limit });
    return () => publish?.(id, null);
  }, [publish, id, attention, label, queued, limit]);
  return scope?.hosted ? scope.content : null;
}

export function ChatStatusContent({ children, ...meta }: StatusMeta & { children: ReactNode }) {
  const target = useChatStatusContent(meta);
  return target ? createPortal(children, target) : <>{children}</>;
}
