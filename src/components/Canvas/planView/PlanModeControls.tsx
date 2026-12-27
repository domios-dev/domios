import type { PlanView as Plan } from "../planProjection";
import { t, msg } from "../../../i18n";
import { useCallback, useRef, useState } from "react";
import { publishNotice } from "../../../lib/notices";
import { PauseCircle, PlayCircle } from "lucide-react";
import type { ApiConfig } from "../../../lib/types";
import { parkPlan, resumePlan } from "../plansApi";


export interface PlanModeControlsProps {
  plan: Pick<Plan, "id" | "mode" | "status">;
  api?: ApiConfig;
  /** A fixed pause reason; without one the owner is asked for it. */
  reason?: string;
  /** Explains what pausing does beside the button. */
  hint?: boolean;
  /** Names the object on the button ("Pause plan", "Resume plan") where the context does not. */
  noun?: string;
}

export function isPlanParked(plan: Pick<Plan, "mode"> | null | undefined): boolean {
  return plan?.mode === "paused";
}

export const PLAN_PAUSE_HINT = msg("Pausing stops this plan's heartbeats and dispatch until you or the agent resume it.");

export function PlanModeControls({ plan, api, reason, hint = false, noun }: PlanModeControlsProps) {
  const parked = isPlanParked(plan);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);

  const run = useCallback(async (action: () => Promise<void>, failure: string) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    try {
      await action();
    } catch (e) {
      publishNotice({ kind: "toast", severity: "Error", id: `plan-mode:${plan.id}`, title: failure, detail: e instanceof Error ? e.message : String(e) });
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }, [plan.id]);

  const onPark = useCallback(() => {
    if (!api) return;
    const trimmed = (reason ?? window.prompt(t("Reason for pausing this plan:")) ?? "").trim();
    if (!trimmed) return;
    void run(() => parkPlan(api, plan.id, trimmed), t("Plan pause failed"));
  }, [api?.host, api?.port, api?.token, plan.id, reason, run]);

  const onResume = useCallback(() => {
    if (api) void run(() => resumePlan(api, plan.id), t("Plan resume failed"));
  }, [api?.host, api?.port, api?.token, plan.id, run]);

  return (
    <div className="plan-mode-controls" data-testid="plan-mode-controls">
      {parked ? (
        <button
          type="button"
          data-testid="plan-resume-button"
          className="plan-mode-button plan-mode-button-resume"
          onClick={onResume}
          disabled={!api || busy}
          title={api ? t("Resume the paused plan") : t("Connect to Domios to resume")}
        >
          <PlayCircle size={15} />
          <span>{noun === "plan" ? t("Resume plan") : noun ? t("Resume {noun}", { noun }) : t("Resume")}</span>
        </button>
      ) : (
        <button
          type="button"
          data-testid="plan-park-button"
          className="plan-mode-button plan-mode-button-park"
          onClick={onPark}
          disabled={!api || busy || plan.status !== "active" || plan.mode === "complete"}
          title={api ? t(PLAN_PAUSE_HINT) : t("Connect to Domios to pause")}
        >
          <PauseCircle size={15} />
          <span>{noun === "plan" ? t("Pause plan") : noun ? t("Pause {noun}", { noun }) : t("Pause")}</span>
        </button>
      )}
      {hint && <span className="plan-mode-hint">{parked ? t("Paused: no heartbeats or dispatch until resumed.") : t(PLAN_PAUSE_HINT)}</span>}
    </div>
  );
}
