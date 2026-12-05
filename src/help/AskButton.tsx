import { createContext, useContext, useId, type ReactNode } from "react";
import { Bot, ChevronDown, ChevronRight } from "lucide-react";
import { GuideConversation } from "./GuideConversation";

export type OpenGeneralChat = (tabId: string, workspaceId: string) => void;

const GuideAskContext = createContext<{
  expandedId: string | null;
  onToggle: (id: string) => void;
  onOpenChat?: OpenGeneralChat;
} | null>(null);

export function GuideAskProvider({ children, ...value }: {
  children: ReactNode;
  expandedId: string | null;
  onToggle: (id: string) => void;
  onOpenChat?: OpenGeneralChat;
}) {
  return <GuideAskContext.Provider value={value}>{children}</GuideAskContext.Provider>;
}

export function AskButton({ label, question }: { label: string; question: string }) {
  const context = useContext(GuideAskContext);
  const id = useId();
  const expanded = context?.expandedId === id;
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
        onClick={() => context?.onToggle(id)}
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
      {expanded && <div id={id} className="border-t border-[var(--ct-border)] p-3">
        <GuideConversation suggestion={suggestion} contextPrompt={question} onOpenChat={context?.onOpenChat} />
      </div>}
    </div>
  );
}
