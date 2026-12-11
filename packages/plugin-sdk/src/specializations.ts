export interface SessionIdentity {
  tabId: string;
  teamId?: string;
  cwd: string;
  role?: string;
}

export type SpecializationSource = "bundled" | "team" | `plugin:${string}`;

export type SpecializationPromptMode = "normal" | "full_custom";

export type SpecializationContextMode = "compact" | "limited";

export type SpecializationToolPolicy = "default" | "exclusive";

export interface SpecializationContext {
  mode: SpecializationContextMode;
  windowTokens?: number;
  /** Finite ratio strictly in (0, 1). */
  compactThreshold?: number;
  /** Optional compaction focus/preservation guidance (<= 4096 bytes); omitted uses standard compaction. */
  compactInstructions?: string;
  reserveOutputTokens?: number;
  keepRecentTurns?: number;
  pinnedState?: string;
  pinInitialUserTurn?: boolean;
}

export interface SpecializationTools {
  /** `"exclusive"` narrows offered tools strictly to `allow`; `deny` always wins. */
  policy: SpecializationToolPolicy;
  allow: string[];
  deny?: string[];
}

export interface VerifiedPluginVerb {
  plugin: string;
  verb: string;
  usage: string;
  readOnly: boolean;
}

/**
 * Host-validated specialization descriptor delivered as top-level `ctx.specialization`.
 * Precedence for `promptMode`: explicit session `ctx.promptMode` overrides
 * `specialization.promptMode`, which overrides the profile default.
 */
export interface SessionSpecialization {
  id: string;
  harness: string;
  source: SpecializationSource;
  /** Monotonic revision number (present for Team-authored bindings). */
  revision?: number;
  displayName?: string;
  summary?: string;
  /** Replaces layer-1 prose; host `ctx.identity` remains mandatory. */
  basePrompt?: string;
  promptMode?: SpecializationPromptMode;
  context?: SpecializationContext;
  tools?: SpecializationTools;
  /** Owning plugin `agentVerbs` verified by the host at load/session open time. */
  pluginVerbs?: VerifiedPluginVerb[];
}
