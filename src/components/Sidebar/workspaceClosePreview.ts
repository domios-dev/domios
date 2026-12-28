import type { WorkspaceClosePreview as GeneratedPreview } from "../../../gen/WorkspaceClosePreview";

export type WorkspaceClosePreview = GeneratedPreview & {
  tab_count?: number;
  guests?: GeneratedPreview["teams"];
};

export interface WorkspaceGuestReturn {
  name: string;
  count: number;
}

export function workspaceGuestReturns(preview: WorkspaceClosePreview): WorkspaceGuestReturn[] {
  return (preview.guests ?? []).map(team => ({ name: team.name, count: team.members.length }));
}
