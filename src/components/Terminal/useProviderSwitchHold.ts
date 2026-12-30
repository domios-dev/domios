import type { Tab } from "../../lib/types";

export interface SwitchHandoffState {
  active: boolean;
  sourceSessionId: string | null;
  archiveCount: number;
  lastBoundary?: string | null;
}

export function switchHandoffForTab(
  tab: Pick<Tab, "agent_booting" | "context_epoch_archives"> | null | undefined,
): SwitchHandoffState {
  const archives = tab?.context_epoch_archives;
  const last = archives?.[archives.length - 1];
  const active = Boolean(tab?.agent_booting && last?.boundary === "provider_handoff" && last.session_id);
  return { active, sourceSessionId: active ? last!.session_id : null, archiveCount: archives?.length ?? 0,
    lastBoundary: last?.boundary ?? null };
}
