import type { WorkspaceAppWindowMode } from "./workspaceAppWindowModel";

export interface AppSurfaceVisibilityInput {
  mode: WorkspaceAppWindowMode;
  /** The host shows its own UI, not its loading screen; no app is ever drawn over that screen. */
  navigationReady: boolean;
  workspaceViewShown: boolean;
  /** Docked: the dock layout gives the app a slot. */
  hasDockSlot: boolean;
  /** Tab (full): the app is the open selection. */
  selected: boolean;
}

/** Whether an app's surface is on screen. Floating apps stay on screen across workspace views. */
export function appSurfaceVisible(input: AppSurfaceVisibilityInput): boolean {
  if (!input.navigationReady) return false;
  if (input.mode === "floating") return true;
  if (!input.workspaceViewShown) return false;
  return input.mode === "docked" ? input.hasDockSlot : input.selected;
}
