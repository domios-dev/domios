import { t } from "@codeterm/chat-core";
import { ArrowDownLeft, ArrowUpRight, ChevronRight } from "lucide-react";
import { useId, useState, type ReactNode } from "react";
import { ChatCardMenu } from "../ChatCardMenu";
import type { ChatCardMenuItem } from "../blocks/ChatBlockHost";
import { useLiveTabNameResolver } from "./TabNames";
import "./communicationRow.css";

export function CommunicationRow({ name, label, preview, outgoing, expanded, forceOpen, onToggle, status, children,
  details, footer, menu, testId, headerTestId, keepMounted, toolStatus }: {
  name: ReactNode; label: string; preview: string; outgoing?: boolean; expanded: boolean; forceOpen?: boolean;
  onToggle: () => void; status?: ReactNode; children: ReactNode; details?: ReactNode; footer?: ReactNode;
  menu?: readonly ChatCardMenuItem[]; testId?: string; headerTestId?: string;
  keepMounted?: boolean; toolStatus?: string;
}) {
  const regionId = useId();
  const [revealed, setRevealed] = useState(false);
  const open = Boolean(forceOpen || expanded || revealed);
  const Icon = outgoing ? ArrowUpRight : ArrowDownLeft;
  return <section className="ct-communication" data-testid={testId} data-tool-status={toolStatus} aria-label={label}>
    <details open={open} data-chat-disclosure onToggle={(event) => {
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
        <span id={`${regionId}-name`} className="ct-communication__name">{name}</span>
        {status && <span className="ct-communication__status">{status}</span>}
        <span id={`${regionId}-preview`} className="ct-communication__preview">{preview}</span>
        <ChevronRight size={12} aria-hidden className="ct-communication__chevron" />
      </summary>
      <div id={regionId} role="region" aria-label={label} className="ct-communication__body">
        {(open || keepMounted) && <>
        {children}
        <footer className="ct-communication__footer">{footer}{menu?.length ? <ChatCardMenu label={t("Message actions")} items={menu} /> : null}</footer>
        {details && <details className="ct-communication__details"><summary>{t("Details")}</summary>{details}</details>}
        </>}
      </div>
    </details>
  </section>;
}

export function CommunicationGroupName({ names, count }: { names: readonly { label: string; tabRef?: string }[]; count: number }) {
  const resolveName = useLiveTabNameResolver();
  const labels = [...new Set(names.map(({ label, tabRef }) => (tabRef ? resolveName?.(tabRef) : undefined) ?? label))];
  const name = labels.slice(0, 2).join(", ") + (labels.length > 2 ? ` + ${labels.length - 2}` : "");
  return <>{t("{name} · exchange × {count}", { name: name || t("Agents"), count })}</>;
}
