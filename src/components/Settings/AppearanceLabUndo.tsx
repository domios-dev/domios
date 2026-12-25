import { useEffect, useState } from "react";
import { Undo2 } from "lucide-react";
import type { AppearanceProposal } from "../../lib/appearance";
import { APPEARANCE_CHANGED, appearanceError, changeAppearance, readAppearance, type AppearanceTarget } from "../../lib/appearanceClient";
import { AppearanceAppliedLabel, AppearanceUndoButton } from "./AppearanceLabPanelControls";
import { t } from "../../i18n";
import "./appearance.css";
import "./appearanceTry.css";

/** `compact` is a single quiet icon button (for Settings, beside the theme picker); the label lives in its tooltip. */
export function AppearanceLabUndo({ peer, disabled, compact = false }: { peer?: string; disabled?: boolean; compact?: boolean }) {
  const [active, setActive] = useState<AppearanceProposal>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    let live = true;
    let receivedChange = false;
    const onChange = (event: Event) => {
      const { target, receipt } = (event as CustomEvent<{ target: AppearanceTarget; receipt: AppearanceProposal }>).detail;
      if (peer !== target.peer) return;
      receivedChange = true;
      setActive(receipt.can_undo ? receipt : undefined);
    };
    window.addEventListener(APPEARANCE_CHANGED, onChange);
    void readAppearance({ machine: peer ?? "local", peer }).then(current => {
      if (live && !receivedChange) setActive(current.active ?? undefined);
    }).catch(() => {});
    return () => {
      live = false;
      window.removeEventListener(APPEARANCE_CHANGED, onChange);
    };
  }, [peer]);

  if (!active?.can_undo) return null;
  async function undo() {
    if (!active || busy || disabled) return;
    setBusy(true);
    setError("");
    try {
      const target = { machine: peer ?? "local", peer };
      await changeAppearance(target, active.id, "undo");
      setActive(latest => latest?.id === active.id ? undefined : latest);
      const current = await readAppearance(target).catch(() => undefined);
      if (current?.active?.id !== active.id) {
        setActive(latest => latest ?? current?.active ?? undefined);
      }
    } catch (failure) {
      setError(appearanceError(failure));
    } finally {
      setBusy(false);
    }
  }
  const label = t("Undo · back to {theme}", { theme: active.previous.theme.name });
  if (compact) {
    return <button type="button" className="ct-settings-icon-btn" aria-label={label} title={error || label}
      disabled={busy || Boolean(disabled)} onClick={() => void undo()}>
      <Undo2 size={15} aria-hidden="true" />
    </button>;
  }
  return <div className="ct-appearance-lab text-[13px]">
    <div className="ct-appearance-try__actions">
      {active.theme_label && <div className="ct-appearance-changes__status" role="status" aria-live="polite" data-state="applied">
        <AppearanceAppliedLabel receipt={active} />
      </div>}
      <AppearanceUndoButton label={label} disabled={busy || Boolean(disabled)} onUndo={() => void undo()} />
    </div>
    {error && <p className="ct-appearance-error" role="alert">{error}</p>}
  </div>;
}
