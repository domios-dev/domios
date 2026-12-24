import { createContext, useCallback, useContext, useId, useRef, useState, type ReactNode } from "react";
import { ArrowUpRight, Bot, X } from "lucide-react";
import { composeGuideQuestion } from "@codeterm/chat-core";
import { getCurrentTabUiMode, setClientTabUiMode } from "../lib/clientTabUiMode";
import { useBackDismissal } from "../lib/backDismissal";
import { uid } from "../lib/uid";
import { AnchoredPopover } from "../components/shared/AnchoredPopover";
import { Button } from "../components/shared/Button";
import type { TransientChatMount, TransientChatRequest } from "../components/Terminal/transientTabChat";
import { t } from "../i18n";

export interface GuideChatTarget {
  tabId: string;
  open: () => void;
  mount: (portal: TransientChatMount | null) => void;
}

const GuideAskContext = createContext<{
  expandedId: string | null;
  onToggle: (id: string) => void;
  onClose: (id: string) => void;
  chat?: GuideChatTarget;
} | null>(null);

export function GuideAskProvider({ children, ...value }: {
  children: ReactNode;
  expandedId: string | null;
  onToggle: (id: string) => void;
  onClose: (id: string) => void;
  chat?: GuideChatTarget;
}) {
  return <GuideAskContext.Provider value={value}>{children}</GuideAskContext.Provider>;
}

export function AskButton({ label, question }: { label: string; question: string }) {
  const context = useContext(GuideAskContext);
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const [request, setRequest] = useState<TransientChatRequest | null>(null);
  const open = context?.expandedId === id;
  const chat = context?.chat;
  const rawSuggestion = label.replace(/^Ask the General Agent:\s*/, "");
  const displayLabel = t(label);
  const displaySuggestion = t(rawSuggestion);
  const mount = chat?.mount;
  const mountChat = useCallback((host: HTMLDivElement | null) => {
    mount?.(host && request ? { host, request } : null);
  }, [mount, request]);
  const close = () => context?.onClose(id);
  useBackDismissal(open, close);

  return (
    <div className="ct-card ct-card--static overflow-hidden">
      <button
        ref={trigger}
        type="button"
        data-testid="help-ask"
        aria-label={displayLabel}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => {
          if (!open && chat) {
            if (getCurrentTabUiMode(chat.tabId) !== "chat") setClientTabUiMode(chat.tabId, "chat");
            // Sent payload stays raw English; only the displayed label/suggestion translates.
            setRequest({ id: uid(), prompt: composeGuideQuestion(question, rawSuggestion, navigator.language) });
          }
          context?.onToggle(id);
        }}
        className="flex w-full items-center gap-3 px-3 py-2.5 text-left text-sm hover:bg-[var(--ct-hover)] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--ct-accent)]"
      >
        <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-[color-mix(in_srgb,var(--ct-accent)_14%,transparent)] text-[var(--ct-accent)]">
          <Bot aria-hidden size={16} />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block font-medium text-[var(--ct-fg)]">Ask General</span>
          <span className="block text-xs text-[var(--ct-muted-fg)]">{displaySuggestion}</span>
        </span>
        <ArrowUpRight aria-hidden size={15} className="shrink-0 text-[var(--ct-muted-fg)]" />
      </button>
      <AnchoredPopover open={open} anchor={trigger} placement="bottom-end" shift gap={8}
        width="min(34rem, calc(100vw - 1.5rem))" style={{ height: "min(29rem, 68dvh)" }} onClose={close}>
        <section id={id} role="dialog" aria-label="Ask General" className="flex h-full flex-col overflow-hidden rounded-xl border border-[var(--ct-border)] bg-[var(--ct-bg)] shadow-2xl">
          <div className="flex shrink-0 items-center gap-1 border-b border-[var(--ct-border-subtle)] px-3 py-1.5">
            <span className="mr-auto text-sm font-medium text-[var(--ct-fg)]">Ask General</span>
            {chat && <Button variant="ghost" size="compact" className="gap-1.5 text-xs" onClick={chat.open}>
              Open chat <ArrowUpRight aria-hidden size={13} />
            </Button>}
            <Button variant="icon" size="compact" aria-label="Close Ask General" onClick={() => { close(); trigger.current?.focus({ preventScroll: true }); }}>
              <X aria-hidden size={15} />
            </Button>
          </div>
          {chat ? <div ref={mountChat} className="relative min-h-0 flex-1" />
            : <p role="status" className="p-3 text-sm text-[var(--ct-muted-fg)]">General is unavailable.</p>}
        </section>
      </AnchoredPopover>
    </div>
  );
}
