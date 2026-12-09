import { workspaceAppsSelectionStore } from "../../lib/workspaceApps";
import { planSidePanelStore } from "./planSidePanelStore";
import { openWorkspacePlanCanvas, resolveRemoteTeamEffortAction, type RemoteTeamEffortNavigationInput } from "./workspacePlanEntry";

/** Opens a paired machine's Team the way its sidebar row does: a jump opens the canvas, otherwise the task drawer. */
export function openRemoteTeamEffort(input: RemoteTeamEffortNavigationInput, beforeCanvas?: () => void): void {
  const action = resolveRemoteTeamEffortAction(input);
  if (action.kind === "canvas") {
    planSidePanelStore.close();
    beforeCanvas?.();
    openWorkspacePlanCanvas(action.target);
  } else {
    workspaceAppsSelectionStore.close();
    planSidePanelStore.open(action.target);
  }
}
