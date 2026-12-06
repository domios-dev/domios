const STORAGE_KEY = "codeterm.sidebar.team-disclosures";

interface TeamDisclosureState {
  expanded?: boolean;
  managersExpanded?: boolean;
  agentsExpanded?: boolean;
  workersExpanded?: boolean;
  sleepingWorkersExpanded?: boolean;
  terminalsExpanded?: boolean;
  cronsExpanded?: boolean;
}

function readStates(): Record<string, TeamDisclosureState> {
  try {
    const value = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? "{}");
    return value && typeof value === "object" ? value : {};
  } catch {
    return {};
  }
}

export function loadTeamDisclosureState(teamId: string): Required<TeamDisclosureState> {
  const state = readStates()[teamId];
  return {
    expanded: state?.expanded !== false,
    managersExpanded: state?.managersExpanded !== false,
    agentsExpanded: state?.agentsExpanded !== false,
    workersExpanded: state?.workersExpanded !== false,
    sleepingWorkersExpanded: state?.sleepingWorkersExpanded === true,
    terminalsExpanded: state?.terminalsExpanded === true,
    cronsExpanded: state?.cronsExpanded === true,
  };
}

export function persistTeamDisclosureState(teamId: string, patch: TeamDisclosureState) {
  try {
    const states = readStates();
    states[teamId] = { ...states[teamId], ...patch };
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(states));
  } catch {}
}
