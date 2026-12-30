import { t } from "@codeterm/chat-core";
import { ArrowDownLeft, ArrowUpRight } from "lucide-react";
import type { MessageMarkerState } from "../MessageMarker";
import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ChatCardMenu } from "../ChatCardMenu";
import type { ChatCardMenuItem } from "../blocks/ChatBlockHost";
import { CHAT_DISCLOSURE_READY, CHAT_DISCLOSURE_REMOVED, CHAT_DISCLOSURE_REVEAL, signalChatDisclosure } from "../revealChatDisclosures";
import "./communicationRow.css";

export function CommunicationRow({ name, kind, label, preview, outgoing, expanded, onToggle, status, children, attachments,
  details, footer, menu, notice, marker, testId, headerTestId, toolStatus }: {
  marker?: MessageMarkerState;
  name: ReactNode; kind?: "received" | "sent" | "report"; label: string; preview: string; outgoing?: boolean; expanded: boolean;
  onToggle: () => void; status?: ReactNode; children: ReactNode; details?: ReactNode; footer?: ReactNode;
  menu?: readonly ChatCardMenuItem[]; testId?: string; headerTestId?: string;
  toolStatus?: string; attachments?: ReactNode; notice?: ReactNode;
}) {
  const regionId = useId();
  const [revealed, setRevealed] = useState<boolean | null>(null);
  const open = revealed ?? expanded;
  const disclosureRef = useRef<HTMLDetailsElement>(null);
  useLayoutEffect(() => { setRevealed(null); }, [expanded]);
  useLayoutEffect(() => {
    const disclosure = disclosureRef.current;
    if (!disclosure) return;
    const reveal = () => { setRevealed(true); if (!expanded) onToggle(); };
    disclosure.addEventListener(CHAT_DISCLOSURE_REVEAL, reveal);
    return () => disclosure.removeEventListener(CHAT_DISCLOSURE_REVEAL, reveal);
  }, [expanded, onToggle]);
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
  return <section role="group" className="ct-communication" data-testid={testId} data-marker-state={marker?.state} data-tool-status={toolStatus} data-communication-kind={kind ?? (outgoing ? "sent" : "received")} aria-label={label}>
    <span id={`${regionId}-status`} className="sr-only" role="status" aria-live="polite">{marker?.label}</span>
    <details ref={disclosureRef} open={open} data-chat-disclosure data-chat-disclosure-managed>
      <summary className="ct-communication__head" data-testid={headerTestId} role="button" aria-label={label} aria-expanded={open} aria-controls={regionId} aria-describedby={`${regionId}-name ${regionId}-preview ${regionId}-status`}
      onClickCapture={(event) => { if ((event.target as Element).closest?.("button")) event.preventDefault(); }} onClick={(event) => {
        const target = event.target as Element;
        if (typeof target.closest === "function" && target.closest("button, a, input, select")) return;
        event.preventDefault();
        setRevealed(!open);
        const next = !open;
        if (next !== expanded) onToggle();
      }}>
        <Icon size={14} aria-hidden className="ct-communication__direction" />
        <span id={`${regionId}-name`} className="ct-communication__name" title={typeof name === "string" ? name : undefined}>{name}</span>
        <span className="ct-communication__content">
          <span id={`${regionId}-preview`} className="ct-communication__preview">{preview}</span>
        </span>
        <span className="ct-communication__attachments">{attachments}</span>
        <span className="ct-communication__marker"><ChatCardMenu joinRow fallback label={t("Message actions")} marker={marker ?? (status ? { state: "waiting", label, content: status } : undefined)} items={menu ?? []} /></span>
      </summary>
      <div id={regionId} role="region" aria-label={label} className="ct-communication__body">
        {open && <>
        {children}
        <footer className="ct-communication__footer">{footer}</footer>
        {details && <details className="ct-communication__details"><summary>{t("Details")}</summary>{details}</details>}
        </>}
      </div>
    </details>
    {notice && open && <div className="ct-communication__body">{notice}</div>}
  </section>;
}
