import { t } from "@codeterm/chat-core";
import { ArrowDownLeft, ArrowUpRight, ChevronRight } from "lucide-react";
import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ChatCardMenu } from "../ChatCardMenu";
import type { ChatCardMenuItem } from "../blocks/ChatBlockHost";
import { CHAT_DISCLOSURE_READY, CHAT_DISCLOSURE_REMOVED, signalChatDisclosure } from "../revealChatDisclosures";
import "./communicationRow.css";

export function CommunicationRow({ name, kind, kindLabel, label, preview, outgoing, expanded, forceOpen, onToggle, status, children,
  details, footer, menu, testId, headerTestId, toolStatus }: {
  name: ReactNode; kind?: "received" | "sent" | "report"; kindLabel?: string; label: string; preview: string; outgoing?: boolean; expanded: boolean; forceOpen?: boolean;
  onToggle: () => void; status?: ReactNode; children: ReactNode; details?: ReactNode; footer?: ReactNode;
  menu?: readonly ChatCardMenuItem[]; testId?: string; headerTestId?: string;
  toolStatus?: string;
}) {
  const regionId = useId();
  const [revealed, setRevealed] = useState(false);
  const open = Boolean(forceOpen || expanded || revealed);
  const disclosureRef = useRef<HTMLDetailsElement>(null);
  useLayoutEffect(() => {
    const disclosure = disclosureRef.current;
    if (!disclosure) return;
    disclosure.dataset.chatDisclosureReady = String(open);
    if (open) signalChatDisclosure(disclosure, CHAT_DISCLOSURE_READY);
  }, [open]);
  useEffect(() => {
    const disclosure = disclosureRef.current;
    return () => { if (disclosure && !disclosure.isConnected) signalChatDisclosure(disclosure, CHAT_DISCLOSURE_REMOVED); };
  }, []);
  const Icon = outgoing ? ArrowUpRight : ArrowDownLeft;
  return <section role="group" className="ct-communication" data-testid={testId} data-tool-status={toolStatus} data-communication-kind={kind ?? (outgoing ? "sent" : "received")} aria-label={label}>
    <details ref={disclosureRef} open={open} data-chat-disclosure data-chat-disclosure-managed onToggle={(event) => {
      const next = event.currentTarget.open;
      if (forceOpen && !next) { event.currentTarget.open = true; return; }
      if (next !== open) { setRevealed(next); if (next !== expanded) onToggle(); }
    }}>
      <summary className="ct-communication__head" data-testid={headerTestId} role="button" aria-label={label} aria-expanded={open} aria-controls={regionId} aria-describedby={`${regionId}-name ${regionId}-preview`} onClick={(event) => {
        const target = event.target as Element;
        if (typeof target.closest === "function" && target.closest("button, a, input, select")) return;
        event.preventDefault();
        if (forceOpen) return;
        setRevealed(!open);
        const next = !open;
        if (next !== expanded) onToggle();
      }}>
        <Icon size={14} aria-hidden className="ct-communication__direction" />
        <span id={`${regionId}-name`} className="ct-communication__name">{name}{kindLabel && <span className="ct-communication__kind"> · {kindLabel}</span>}</span>
        {status && <span className="ct-communication__status">{status}</span>}
        <span id={`${regionId}-preview`} className="ct-communication__preview">{preview}</span>
        <ChevronRight size={12} aria-hidden className="ct-communication__chevron" />
      </summary>
      <div id={regionId} role="region" aria-label={label} className="ct-communication__body">
        {open && <>
        {children}
        <footer className="ct-communication__footer">{footer}{menu?.length ? <ChatCardMenu label={t("Message actions")} items={menu} /> : null}</footer>
        {details && <details className="ct-communication__details"><summary>{t("Details")}</summary>{details}</details>}
        </>}
      </div>
    </details>
  </section>;
}
