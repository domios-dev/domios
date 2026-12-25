import { InlineErrorNotice } from "../../shared/ErrorNotice";
import { t, msg } from "../../../i18n";
import { useEffect, useRef, useState, type KeyboardEvent, type MouseEvent } from "react";
import { createPortal } from "react-dom";
import {
  PLAN_PAUSE_EFFECT_LABEL,
  PLAN_PAUSE_ROLE_LABEL,
  type PlanLifecycleConfirm,
  type PlanLifecycleKind,
  type PlanLifecyclePreview,
  type PlanLifecyclePreviewLoader,
} from "../planLifecycle";
import { trapDialogTab } from "../../shared/dialogFocusTrap";

export interface MissionControlPlanLifecycleDialogProps {
  kind: PlanLifecycleKind;
  planId: string;
  loadPreview?: PlanLifecyclePreviewLoader;
  onConfirm?: PlanLifecycleConfirm;
  onClose: () => void;
}

type PreviewState =
  | { status: "loading" }
  | { status: "ready"; preview: PlanLifecyclePreview }
  | { status: "error"; message: string };

const COPY: Record<PlanLifecycleKind, { title: string; confirm: string; agents: string; schedules: string; effects: string }> = {
  pause: {
    title: msg("Pause plan"),
    confirm: "Pause",
    agents: "Notified to pause",
    schedules: "Schedules disabled",
    effects: "Silenced",
  },
  resume: {
    title: msg("Resume plan"),
    confirm: "Resume",
    agents: "Notified to continue",
    schedules: "Schedules restarted",
    effects: "Restored",
  },
};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function MissionControlPlanLifecycleDialog({
  kind,
  planId,
  loadPreview,
  onConfirm,
  onClose,
}: MissionControlPlanLifecycleDialogProps) {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const loaderRef = useRef(loadPreview);
  loaderRef.current = loadPreview;
  const [state, setState] = useState<PreviewState>({ status: "loading" });
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const copy = COPY[kind];
  const copyTitle = t(copy.title);
  const copyConfirm = t(copy.confirm);
  const copyAgents = t(copy.agents);
  const copySchedules = t(copy.schedules);
  const copyEffects = t(copy.effects);
  const testId = `mission-control-plan-${kind}-dialog`;
  const titleId = `${testId}-title`;
  const summaryId = `${testId}-summary`;

  useEffect(() => {
    let active = true;
    setState({ status: "loading" });
    const loader = loaderRef.current;
    if (!loader) {
      setState({ status: "error", message: t("Preview unavailable") });
      return;
    }
    loader(planId, kind)
      .then((preview) => {
        if (active) setState({ status: "ready", preview });
      })
      .catch((error: unknown) => {
        if (active) setState({ status: "error", message: errorMessage(error) });
      });
    return () => {
      active = false;
    };
  }, [planId, kind]);

  useEffect(() => {
    dialogRef.current?.querySelector<HTMLElement>("[data-autofocus]")?.focus();
  }, []);

  const preview = state.status === "ready" ? state.preview : null;
  const canConfirm = Boolean(preview?.applicable && onConfirm && !submitting);

  const cancel = () => {
    if (!submitting) onClose();
  };

  const confirm = async () => {
    if (!canConfirm || !onConfirm) return;
    setSubmitting(true);
    setSubmitError(null);
    try {
      await onConfirm(planId, kind);
      onClose();
    } catch (error) {
      setSubmitError(errorMessage(error));
      setSubmitting(false);
    }
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    event.stopPropagation();
    if (event.key === "Escape") {
      event.preventDefault();
      cancel();
      return;
    }
    trapDialogTab(event, dialogRef.current);
  };

  const onBackdropMouseDown = (event: MouseEvent<HTMLDivElement>) => {
    if (event.target === event.currentTarget) cancel();
  };

  return createPortal(
    <div className="mc-lifecycle-backdrop" data-testid={`${testId}-backdrop`} onMouseDown={onBackdropMouseDown}>
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={summaryId}
        aria-busy={state.status === "loading" || submitting}
        data-testid={testId}
        data-plan-id={planId}
        className="mc-lifecycle-dialog"
        onKeyDown={onKeyDown}
        onClick={(event) => event.stopPropagation()}
      >
        <h2 id={titleId} className="mc-lifecycle-title">
          {copyTitle}
        </h2>
        <p id={summaryId} className="mc-lifecycle-meta">
          {state.status === "loading" && t("Loading preview")}
          {state.status === "error" && t("Preview unavailable")}
          {preview && (preview.plan_title || preview.plan_id)}
        </p>
        {state.status === "error" && (
          <InlineErrorNotice error={state.message} operation={t("previewing this plan change")} blocking />
        )}
        {preview && !preview.applicable && (
          <p role="status" className="mc-lifecycle-meta" data-testid={`${testId}-not-applicable`}>
            {preview.not_applicable_reason ?? t("Nothing to change")}
          </p>
        )}
        {preview?.applicable && (
          <>
            <section className="mc-lifecycle-section" aria-label={copyAgents}>
              <h3>{copyAgents}</h3>
              {preview.agents.length === 0 ? (
                <p className="mc-lifecycle-meta">No live agents</p>
              ) : (
                <ul className="mc-lifecycle-list" data-testid={`${testId}-agents`}>
                  {preview.agents.map((agent) => (
                    <li
                      key={agent.tab_id}
                      data-testid="mission-control-plan-lifecycle-agent"
                      data-tab-id={agent.tab_id}
                      data-available={agent.available ? "true" : "false"}
                    >
                      <span className="mc-lifecycle-name">{agent.name}</span>
                      <span className="mc-lifecycle-tag">{t(PLAN_PAUSE_ROLE_LABEL[agent.role])}</span>
                      {!agent.available && <span className="mc-lifecycle-unavailable">Unavailable</span>}
                    </li>
                  ))}
                </ul>
              )}
            </section>
            <section className="mc-lifecycle-section" aria-label={copySchedules}>
              <h3>{copySchedules}</h3>
              {preview.schedules.length === 0 ? (
                <p className="mc-lifecycle-meta">None</p>
              ) : (
                <ul className="mc-lifecycle-list" data-testid={`${testId}-schedules`}>
                  {preview.schedules.map((schedule) => (
                    <li
                      key={schedule.job_id}
                      data-testid="mission-control-plan-lifecycle-schedule"
                      data-job-id={schedule.job_id}
                    >
                      <span className="mc-lifecycle-name">{schedule.name}</span>
                    </li>
                  ))}
                </ul>
              )}
            </section>
            <section className="mc-lifecycle-section" aria-label={copyEffects}>
              <h3>{copyEffects}</h3>
              <ul className="mc-lifecycle-list" data-testid={`${testId}-effects`}>
                {preview.effects.map((effect) => (
                  <li key={effect} data-testid="mission-control-plan-lifecycle-effect" data-effect={effect}>
                    <span className="mc-lifecycle-name">{t(PLAN_PAUSE_EFFECT_LABEL[effect])}</span>
                  </li>
                ))}
              </ul>
              {preview.restore_mode && (
                <p className="mc-lifecycle-meta" data-testid={`${testId}-restore-mode`}>
                  {t("Returns to {mode}", { mode: preview.restore_mode })}
                </p>
              )}
            </section>
          </>
        )}
        {submitError && (
          <InlineErrorNotice error={submitError} operation={t("updating this plan")} blocking />
        )}
        <div className="mc-lifecycle-actions">
          <button
            type="button"
            data-autofocus
            className="mc-lifecycle-button"
            data-testid={`mission-control-plan-${kind}-cancel`}
            disabled={submitting}
            onClick={cancel}
          >
            Cancel
          </button>
          <button
            type="button"
            className="mc-lifecycle-button mc-lifecycle-button-primary"
            data-testid={`mission-control-plan-${kind}-confirm`}
            disabled={!canConfirm}
            onClick={() => void confirm()}
          >
            {copyConfirm}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
