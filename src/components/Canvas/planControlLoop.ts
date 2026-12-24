type PlanHydrated<T, K extends keyof T, N extends keyof T = never> = Pick<{ [P in keyof T]: T[P] | (P extends N ? null : never) }, K> & Partial<Omit<{ [P in keyof T]: T[P] | (P extends N ? null : never) }, K>>;

export type ControlLoopMode = import("../../../gen/ControlLoopMode").ControlLoopMode;

export type CuratorRound = PlanHydrated<Pick<import("../../../gen/CuratorRound").CuratorRound, Extract<keyof import("../../../gen/CuratorRound").CuratorRound, "number" | "started_at" | "ended_at" | "outcome" | "summary" | "next_delay_secs" | "reason" | "learnings" | "save_id">>, "number" | "started_at" | "ended_at" | "outcome" | "summary" | "next_delay_secs" | "reason" | "learnings" | "save_id", "ended_at" | "save_id">;

export type PlanSummaryControlLoop = import("../../../gen/PlanSummaryControlLoop").PlanSummaryControlLoop;

export type PlanControlLoop = Omit<PlanSummaryControlLoop, "running" | "suspended_reason" | "fallback_reason" | "schedule_error" | "status_reason"> & {
  running?: (Pick<import("../../../gen/CuratorRun").CuratorRun, "number"> & Partial<Omit<import("../../../gen/CuratorRun").CuratorRun, "number">>) | null;
  suspended_reason?: string | null;
  fallback_reason: string | null;
  schedule_error?: string | null;
  status_reason?: string | null;
  manual_run_requested?: boolean;
  heartbeat_interval_secs?: number | null;
  last_round?: CuratorRound | null;
  counts_7d?: import("../../../gen/ControlLoop").ControlLoop["counts_7d"];
};

export type ControlLoopUpdate = Omit<PlanHydrated<Pick<import("../../../gen/ControlLoopUpdate").ControlLoopUpdate, Extract<keyof import("../../../gen/ControlLoopUpdate").ControlLoopUpdate, "mode" | "heartbeat_interval_secs">>, "mode", "heartbeat_interval_secs">, "mode"> & {
  mode: ControlLoopMode;
};

