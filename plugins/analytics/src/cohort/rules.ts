export interface CohortRules {
  /** Fewest tasks a cell needs before it can be compared at all. */
  minN: number;
  /** Normal quantile for the Wilson interval (1.96 = 95%). */
  wilsonZ: number;
  /** First-pass failure rate at or above which a cell needs more effort or a stronger model. */
  raiseFailRate: number;
  /** Relative time gap: a rival faster by more than this share of a cell's minutes outranks cost. */
  timeMargin: number;
  /** Relative cost gap: a rival must be cheaper by more than this share of a cell's cost to outrank it. */
  costMargin: number;
}

export const RULES: CohortRules = {
  minN: 3,
  wilsonZ: 1.96,
  raiseFailRate: 0.4,
  timeMargin: 0.25,
  costMargin: 0.25,
};
