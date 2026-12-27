import { useEffect, useId, useRef, useState } from "react";
import { Check, Copy, X } from "lucide-react";
import { buildHash } from "../../lib/buildStamp";
import { localJson } from "../../lib/webApi";
import { AnchoredPopover } from "../shared/AnchoredPopover";
import { Button } from "../shared/Button";
import { t } from "../../i18n";

type CopyState = "" | "copied" | "failed";

export function DevBuildDot({ label, version }: { label: string; version: string }) {
  const [open, setOpen] = useState(false);
  const [daemonRevision, setDaemonRevision] = useState<string>();
  const [copyState, setCopyState] = useState<CopyState>("");
  const panelId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const frontendRevision = buildHash();

  useEffect(() => {
    if (!open) return;
    let active = true;
    void localJson<{ build?: string }>("GET", "/api/health").then(health => {
      if (active) setDaemonRevision(health.build);
    }).catch(() => {
      if (active) setDaemonRevision(undefined);
    });
    return () => { active = false; };
  }, [open]);

  const copy = async () => {
    const lines = [`Domios ${label}`, `Frontend revision: ${frontendRevision}`];
    if (daemonRevision) lines.push(`Daemon revision: ${daemonRevision}`);
    try {
      await navigator.clipboard.writeText(lines.join("\n"));
      setCopyState("copied");
    } catch {
      setCopyState("failed");
    }
  };

  const copyStatusLabel = copyState === "copied"
    ? t("Build details copied")
    : copyState === "failed"
      ? t("Could not copy build details")
      : "";

  return (
    <span
      className="ct-dev-dot"
      onPointerEnter={(event) => { if (event.pointerType === "mouse") setOpen(true); }}
    >
      <button
        ref={triggerRef}
        type="button"
        className="ct-dev-dot__button"
        aria-label={t("Development build, version {version}", { version })}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        onClick={() => setOpen(true)}
      >
        <span aria-hidden="true" className="ct-dev-dot__mark" />
      </button>
      <AnchoredPopover open={open} anchor={triggerRef} placement="bottom-start" gap={6}>
        <section id={panelId} role="dialog" aria-label="Development build details" className="ct-card ct-card--static w-max max-w-[min(22rem,90vw)] p-3 shadow-xl">
          <div className="flex items-center gap-1">
            <strong className="mr-auto pr-2 text-sm text-[var(--ct-fg)]">{label}</strong>
            <Button variant="icon" size="compact" aria-label="Copy build details" title="Copy build details" onClick={() => { void copy(); }}>
              {copyState === "copied" ? <Check size={13} aria-hidden /> : <Copy size={13} aria-hidden />}
            </Button>
            <Button variant="icon" size="compact" aria-label="Close build details" title="Close" onClick={() => {
              setOpen(false);
              setCopyState("");
              triggerRef.current?.focus({ preventScroll: true });
            }}><X size={14} aria-hidden /></Button>
          </div>
          <dl className="mt-2 grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-3 gap-y-1 text-xs">
            <dt className="text-[var(--ct-muted-fg)]">Frontend revision</dt>
            <dd className="break-all font-mono select-text">{frontendRevision}</dd>
            {daemonRevision && <>
              <dt className="text-[var(--ct-muted-fg)]">Daemon revision</dt>
              <dd className="break-all font-mono select-text">{daemonRevision}</dd>
            </>}
          </dl>
          <span className="sr-only" role="status">{copyStatusLabel}</span>
        </section>
      </AnchoredPopover>
    </span>
  );
}
