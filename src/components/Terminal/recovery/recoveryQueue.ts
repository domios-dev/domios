export type RecoverySeverity = "red" | "yellow" | "grey";

export interface RecoveryEntry {
  id: string;
  /** Surfaces reporting the same cause share a key, so the owner sees it once. */
  cause: string;
  severity: RecoverySeverity;
  /** Among entries for one cause, the higher rank describes it (a specific surface over a generic one). */
  rank?: number;
  /** A grey entry that a red entry of this cause already explains is dropped, not queued. */
  explainedBy?: string;
  /** A recovery the owner started stays on screen until it resolves. */
  busy?: boolean;
  /** Arrival order; newer is larger. */
  seq: number;
}

const WEIGHT: Record<RecoverySeverity, number> = { red: 2, yellow: 1, grey: 0 };

/** One entry per cause: the recovery in progress first, then by severity, then newest. */
export function recoveryQueue(entries: readonly RecoveryEntry[]): RecoveryEntry[] {
  const byCause = new Map<string, RecoveryEntry>();
  for (const entry of entries) {
    const held = byCause.get(entry.cause);
    if (!held) { byCause.set(entry.cause, entry); continue; }
    const rank = (entry.rank ?? 0) - (held.rank ?? 0);
    const shown = rank > 0 || (rank === 0 && entry.seq > held.seq) ? entry : held;
    byCause.set(entry.cause, {
      ...shown,
      severity: WEIGHT[entry.severity] > WEIGHT[held.severity] ? entry.severity : held.severity,
      busy: entry.busy || held.busy,
    });
  }
  const queue = [...byCause.values()];
  const red = new Set(queue.filter(entry => entry.severity === "red").map(entry => entry.cause));
  return queue
    .filter(entry => !(entry.severity === "grey" && entry.explainedBy && red.has(entry.explainedBy)))
    .sort((a, b) => Number(Boolean(b.busy)) - Number(Boolean(a.busy)) || WEIGHT[b.severity] - WEIGHT[a.severity] || b.seq - a.seq);
}

/** The shown cause stays put while it is queued and the owner chose it; otherwise the head of the queue shows. */
export function shownRecovery(queue: readonly RecoveryEntry[], chosen: string | null): number {
  if (queue[0]?.busy) return 0;
  const index = queue.findIndex(entry => entry.cause === chosen);
  return index < 0 ? 0 : index;
}

const SECRET_PATTERNS: readonly (readonly [RegExp, string])[] = [
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [redacted]"],
  [/\b(sk|rk|pk|ghp|gho|ghs|github_pat|xox[abprs])[-_][A-Za-z0-9_-]{8,}/g, "[redacted]"],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+/g, "[redacted]"],
  [/((?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|password|authorization)["']?\s*[=:]\s*["']?)(?!(?:Bearer|Basic|\[redacted\]))[^\s"'&,;}]{6,}/gi, "$1[redacted]"],
  [/(\/\/)[^/\s:@]+:[^/\s@]+@/g, "$1[redacted]@"],
];

/** Details keep codes, paths and ids; credential-shaped values never reach the screen or the clipboard. */
export function redactSecrets(text: string): string {
  return SECRET_PATTERNS.reduce((current, [pattern, replacement]) => current.replace(pattern, replacement), text);
}
