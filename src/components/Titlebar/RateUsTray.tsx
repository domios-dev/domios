import { useCallback, useEffect, useId, useRef, useState } from "react";
import { siteLinks } from "../../../shared/siteLinks";
import { loadConfig, setUiSettings } from "../../lib/clientSettings";
import { nativeBridge } from "../../lib/nativeBridge";
import { answerRateUs, isRateUsDue, parseRateUs, recordActivity, type RateUsAction, type RateUsState } from "./rateUsModel";

export function RateUsInvite({ id, titleId, onAnswer }: { id: string; titleId: string; onAnswer: (action: RateUsAction) => void }) {
  return <section id={id} role="region" aria-labelledby={titleId} data-testid="rate-us-invite"
    className="flex shrink-0 flex-wrap items-center justify-center gap-x-3 gap-y-1 px-3 py-1 text-xs leading-5 text-[var(--ct-muted-fg)]">
    <span id={titleId}>Enjoying Domios?</span>
    <button type="button" className="text-[var(--ct-accent)] hover:underline" onClick={() => onAnswer("star")}>Rate</button>
    <button type="button" className="hover:text-[var(--ct-fg)]" onClick={() => onAnswer("later")}>Later</button>
    <button type="button" className="hover:text-[var(--ct-fg)]" onClick={() => onAnswer("never")}>Don’t ask again</button>
  </section>;
}

export function RateUsTray({ locked = false, now = Date.now }: { locked?: boolean; now?: () => number }) {
  const [state, setState] = useState<RateUsState | null>(null);
  const [visible, setVisible] = useState(false);
  const [blocked, setBlocked] = useState(false);
  const current = useRef<RateUsState | null>(null);
  current.current = state;
  const id = useId();
  const titleId = useId();
  const persist = useCallback((next: RateUsState) => {
    current.current = next;
    setState(next);
    void setUiSettings({ rate_us: next }).catch(() => undefined);
  }, []);
  useEffect(() => {
    let alive = true;
    loadConfig().then(config => { if (alive) setState(parseRateUs(config.ui?.rate_us)); }).catch(() => undefined);
    return () => { alive = false; };
  }, []);
  const finished = state === null || (state.done && !visible);
  useEffect(() => {
    if (finished || locked) return;
    const note = () => {
      const previous = current.current;
      if (!previous) return;
      const modal = Boolean(document.querySelector("[aria-modal='true']"));
      setBlocked(modal);
      if (previous.done) return;
      const timestamp = now();
      const next = recordActivity(previous, timestamp);
      if (isRateUsDue(next, timestamp) && !modal) {
        setVisible(true);
        persist({ ...next, done: true });
      } else if (next !== previous) persist(next);
    };
    note();
    const options = { capture: true, passive: true } as const;
    window.addEventListener("pointerdown", note, options);
    window.addEventListener("keydown", note, options);
    window.addEventListener("focusin", note, options);
    return () => {
      window.removeEventListener("pointerdown", note, options);
      window.removeEventListener("keydown", note, options);
      window.removeEventListener("focusin", note, options);
    };
  }, [finished, locked, now, persist]);
  const answer = (action: RateUsAction) => {
    if (!current.current) return;
    if (action === "star") void nativeBridge.openUrl(siteLinks.repository);
    persist(answerRateUs(current.current, action));
    setVisible(false);
  };
  if (locked || blocked || !visible) return null;
  return <RateUsInvite id={id} titleId={titleId} onAnswer={answer} />;
}
