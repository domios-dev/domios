import { createContext, useContext, useId, type ReactNode } from "react";
import { ArrowUpRight, Bot, ChevronDown, ChevronRight } from "lucide-react";
import { getCurrentTabUiMode, setClientTabUiMode } from "../lib/clientTabUiMode";
import { Button } from "../components/shared/Button";
import { insertChatComposerText } from "../components/Terminal/chatDeliveryComposer";

export interface GuideChatTarget {
  tabId: string;
  open: () => void;
  mount: (node: HTMLDivElement | null) => void;
}

const GuideAskContext = createContext<{
  expandedId: string | null;
  onToggle: (id: string) => void;
  chat?: GuideChatTarget;
} | null>(null);

export function GuideAskProvider({ children, ...value }: {
  children: ReactNode;
  expandedId: string | null;
  onToggle: (id: string) => void;
  chat?: GuideChatTarget;
}) {
  return <GuideAskContext.Provider value={value}>{children}</GuideAskContext.Provider>;
}

export function AskButton({ label, question }: { label: string; question: string }) {
  const context = useContext(GuideAskContext);
  const id = useId();
  const expanded = context?.expandedId === id;
  const chat = context?.chat;
  const suggestion = label.replace(/^Ask the General Agent:\s*/, "");
  const Chevron = expanded ? ChevronDown : ChevronRight;

  return (
    <div className="ct-card ct-card--static overflow-hidden">
      <button
        type="button"
        data-testid="help-ask"
        aria-label={label}
        aria-expanded={expanded}
        aria-controls={expanded ? id : undefined}
        onClick={() => {
          if (!expanded && chat && getCurrentTabUiMode(chat.tabId) !== "chat") setClientTabUiMode(chat.tabId, "chat");
          context?.onToggle(id);
        }}
        className="flex w-full items-center gap-3 px-3 py-2.5 text-left text-sm hover:bg-[var(--ct-hover)] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--ct-accent)]"
      >
        <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-[color-mix(in_srgb,var(--ct-accent)_14%,transparent)] text-[var(--ct-accent)]">
          <Bot aria-hidden size={16} />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block font-medium text-[var(--ct-fg)]">Ask General</span>
          {!expanded && <span className="block text-xs text-[var(--ct-muted-fg)]">{suggestion}</span>}
        </span>
        <Chevron aria-hidden size={15} className="shrink-0 text-[var(--ct-muted-fg)]" />
      </button>
      {expanded && <div id={id} className="border-t border-[var(--ct-border)]">
        {chat ? <>
          <div className="flex flex-wrap items-center justify-between gap-1 px-2 py-1.5">
            <Button variant="ghost" size="compact" className="text-xs" onClick={() => insertChatComposerText(chat.tabId, question)}>
              Use suggested question
            </Button>
            <Button variant="ghost" size="compact" className="gap-1.5 text-xs" onClick={chat.open}>
              Open General chat <ArrowUpRight aria-hidden size={13} />
            </Button>
          </div>
          <div ref={chat.mount} className="relative h-[min(34rem,65dvh)] min-h-72 overflow-hidden" />
        </> : <p role="status" className="p-3 text-sm text-[var(--ct-muted-fg)]">General is unavailable.</p>}
      </div>}
    </div>
  );
}
