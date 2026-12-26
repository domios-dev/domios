import { useCallback, useEffect, useRef, useState } from "react";
import { Activity, Bot, Brain, Check, ListChecks, Loader2, Settings } from "lucide-react";
import type { ApiConfig } from "../../lib/types";
import { useAskGeneral } from "../../help/useAskGeneral";
import { BusySpinner } from "../shared/BusyState";
import { useSupporterResource } from "../Supporter/useSupporterResource";
import { ActivityFeed } from "../Supporter/ActivityFeed";
import { SupporterAllowanceRow } from "../Usage/SupporterAllowanceRow";
import { AnchoredPopover } from "../shared/AnchoredPopover";
import { msg, t, tp } from "../../i18n";

const ASK_PROMPT = "Tell me about Domios's Spinal Cord (the Supporter Agent): what it does for me day to day (memory recall that answers first, Blueprint decisions, quiet team heartbeats that wake the Orchestrator only when something changed), why it is worth turning on, and what connecting it takes. Keep it short and convincing, then offer to set it up for me yourself. If I say yes, connect it.";

const POPOVER_WIDTH = 340;
const GLINT_MIN_MS = 5000;
const GLINT_SPREAD_MS = 12000;

function useIdleGlint(active: boolean) {
  const [glint, setGlint] = useState(0);
  useEffect(() => {
    if (!active) return;
    let timer = 0;
    const schedule = () => {
      timer = window.setTimeout(() => {
        if (!document.hidden) setGlint((value) => value + 1);
        schedule();
      }, GLINT_MIN_MS + Math.random() * GLINT_SPREAD_MS);
    };
    schedule();
    return () => window.clearTimeout(timer);
  }, [active]);
  return glint;
}

interface SpinalStatus {
  connected?: boolean;
  calls_last_day?: number;
}

const VERTEBRA_BONES = [
  { x: 1.5, y: 0.5, width: 7 },
  { x: 1, y: 6.2, width: 8 },
  { x: 1.5, y: 11.9, width: 7 },
] as const;

/**
 * Each bone is its own full-size SVG layer, so the vector edges match the old single SVG while the
 * reflex and glint animate only the layer's transform and its flash copy's opacity (compositor-only).
 */
function Vertebrae({ className }: { className?: string }) {
  return (
    <span className={`ct-spinal-vertebrae ${className ?? ""}`} aria-hidden="true">
      {VERTEBRA_BONES.map((bone) => (
        <span key={bone.y} className="ct-spinal-bone">
          {["", " ct-spinal-bone__flash"].map((variant) => (
            <svg key={variant} className={`ct-spinal-bone__shape${variant}`} viewBox="0 0 10 16">
              <rect x={bone.x} y={bone.y} width={bone.width} height="3.6" rx="1.6" />
            </svg>
          ))}
        </span>
      ))}
    </span>
  );
}

const SENSES = [msg("Memory"), msg("Blueprints"), msg("Heartbeats")] as const;
const ROWS = [22, 70, 118] as const;
const BONES = [10, 32, 54, 76, 98, 120] as const;

function SpinalGraphic() {
  const agents = [t("General", undefined, "agent"), t("Team"), t("Workers")];
  return (
    <svg className="ct-spinal-graphic" viewBox="0 0 280 152" role="img" aria-label="Signals from your agents travel along the spinal cord to memory, Blueprints and team heartbeats">
      {ROWS.map((y, index) => {
        const spineY = BONES[index * 2 + 1] + 6;
        const inbound = `M58 ${y} C 96 ${y}, 104 ${spineY}, 131 ${spineY}`;
        const outbound = `M149 ${spineY} C 176 ${spineY}, 184 ${y}, 222 ${y}`;
        return (
          <g key={y}>
            <path className="ct-spinal-graphic__line" d={inbound} />
            <path className="ct-spinal-graphic__pulse" style={{ animationDelay: `${index * 0.35}s` }} d={inbound} />
            <path className="ct-spinal-graphic__line" d={outbound} />
            <path className="ct-spinal-graphic__pulse ct-spinal-graphic__pulse--out" style={{ animationDelay: `${0.8 + index * 0.35}s` }} d={outbound} />
            <circle className="ct-spinal-graphic__node" cx="44" cy={y} r="13" />
            <text className="ct-spinal-graphic__label" x="44" y={y + 25}>{agents[index]}</text>
            <circle className="ct-spinal-graphic__node ct-spinal-graphic__node--sense" cx="236" cy={y} r="13" />
            <text className="ct-spinal-graphic__label" x="236" y={y + 25}>{t(SENSES[index])}</text>
          </g>
        );
      })}
      <line className="ct-spinal-graphic__cord" x1="140" y1="6" x2="140" y2="138" />
      {BONES.map((y, index) => (
        <rect key={y} className="ct-spinal-graphic__bone" style={{ animationDelay: `${index * 0.14}s` }} x="131" y={y} width="18" height="12" rx="5" />
      ))}
    </svg>
  );
}

/** General-line entry to the Spinal Cord: quiet invitation when off, a selling explainer on click. */
export function SpinalCordButton({ api }: { api: ApiConfig | undefined }) {
  const { data } = useSupporterResource<SpinalStatus>(api, "/api/supporter/status");
  const connected = data?.connected === true;
  const reflexes = data?.calls_last_day ?? 0;
  const [pulse, setPulse] = useState(0);
  const seenReflexes = useRef<number | null>(null);
  useEffect(() => {
    if (!connected) return;
    if (seenReflexes.current !== null && reflexes > seenReflexes.current) setPulse((value) => value + 1);
    seenReflexes.current = reflexes;
  }, [connected, reflexes]);
  const glint = useIdleGlint(!connected);
  const flash = connected ? pulse : glint;
  const glintClass = connected ? "" : " ct-spinal-glint";
  const [open, setOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const { state, ask } = useAskGeneral();
  const close = useCallback(() => setOpen(false), []);

  const openSettings = () => {
    setOpen(false);
    window.dispatchEvent(new CustomEvent("codeterm:open-panel", { detail: { panel: "settings:supporter-agent" } }));
  };

  const toggle = () => setOpen((current) => !current);

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        data-testid="spinal-cord-button"
        data-connected={connected || undefined}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={connected ? t("Spinal Cord, connected") : t("Spinal Cord, not connected yet")}
        className="ct-spinal-btn"
        onClick={toggle}
      >
        <Vertebrae key={`${connected}-${flash}`} className={flash > 0 ? `ct-spinal-vertebrae--reflex${glintClass}` : undefined} />
        {flash > 0 && <span key={`ring-${connected}-${flash}`} className={`ct-spinal-btn__reflex${glintClass}`} aria-hidden="true" />}
        <span className="ct-spinal-btn__label">Spinal Cord</span>
      </button>
      <AnchoredPopover open={open} anchor={buttonRef} gap={8} onClose={close}>
        <div
          role="dialog"
          aria-label="Spinal Cord"
          data-testid="spinal-cord-popover"
          className="ct-menu ct-spinal-pop"
          style={{ width: POPOVER_WIDTH }}
        >
          <div className="ct-spinal-pop__head">
            <span className="ct-spinal-pop__badge"><Vertebrae /></span>
            <span className="min-w-0">
              <span className="ct-spinal-pop__title">Spinal Cord</span>
              <span className="ct-spinal-pop__subtitle">{connected ? t("Connected · your agents have reflexes") : t("The reflexes between your agents")}</span>
            </span>
            <button type="button" className="ct-spinal-pop__settings" data-testid="spinal-cord-settings" aria-label="Spinal Cord settings" title="Settings" onClick={openSettings}>
              <Settings size={15} aria-hidden="true" />
            </button>
          </div>
          {connected && api ? (
            <>
              <SupporterAllowanceRow api={api} />
              <p className="ct-spinal-pop__pulse">
                <span className="ct-spinal-pop__beat ct-live-pulse" aria-hidden="true" />
                {tp("Live · {count} reflex today", "Live · {count} reflexes today", data?.calls_last_day ?? 0)}
              </p>
              <div className="ct-spinal-pop__feed">
                <h3>Recent reflexes</h3>
                <ActivityFeed api={api} embedded memoryOnly />
              </div>
            </>
          ) : (
            <>
              <SpinalGraphic />
              <ul className="ct-spinal-pop__points">
                <li><Brain size={14} aria-hidden="true" />Helps memory find the best matches</li>
                <li><ListChecks size={14} aria-hidden="true" />Evaluates choices in Blueprints</li>
                <li><Activity size={14} aria-hidden="true" />Helps teams work and Orchestrators orchestrate</li>
              </ul>
              <p className="ct-spinal-pop__nudge">Want it? Ask your General — he explains it and can connect it all for you.</p>
              <button type="button" className="ct-spinal-pop__ask" data-ask-state={state} disabled={state === "sending"} onClick={() => void ask(ASK_PROMPT, "Should I set up the Spinal Cord?")}>
                {state === "sending" ? <BusySpinner icon={Loader2} size={14} /> : state === "sent" ? <Check size={14} aria-hidden="true" /> : <Bot size={14} aria-hidden="true" />}
                {state === "sent" ? t("Sent — the General is on it") : state === "error" ? t("The General is not reachable") : t("Ask the General")}
              </button>
            </>
          )}
        </div>
      </AnchoredPopover>
    </>
  );
}
