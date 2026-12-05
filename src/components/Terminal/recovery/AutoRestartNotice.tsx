import type { AgentRuntimeState } from "../../../lib/agentRuntimeState";
import { RecoveryNotice } from "./RecoveryNotice";

/** Domios is restarting a dead always-on runtime into its session; nothing is resent. */
export function AutoRestartNotice({ restart }: { restart: NonNullable<AgentRuntimeState["autoRestart"]> }) {
  return <RecoveryNotice cause="runtime" severity="grey" rank={1} busy testId="runtime-auto-restart"
    title="Restarting the agent…" detail={`Attempt ${restart.attempt} of ${restart.limit}`} />;
}
