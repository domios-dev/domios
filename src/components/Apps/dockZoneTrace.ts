import { invoke } from "@tauri-apps/api/core";
import { DEV_BUILD } from "../../lib/devBuild";
import { DOCK_ZONES, type DockZonesMap } from "./dockZoneModel";

/**
 * DEV diagnostics for a dock zone that loses an app without anyone closing it: every change of
 * zone membership or of the active workspace is written to the shell log with its cause.
 */
export interface DockZoneChange {
  zone: string;
  removed: string[];
  added: string[];
}

export function dockZoneChanges(before: DockZonesMap, after: DockZonesMap): DockZoneChange[] {
  const changes: DockZoneChange[] = [];
  for (const zone of DOCK_ZONES) {
    const was = before[zone]?.order ?? [];
    const now = after[zone]?.order ?? [];
    const removed = was.filter((key) => !now.includes(key));
    const added = now.filter((key) => !was.includes(key));
    if (removed.length > 0 || added.length > 0) changes.push({ zone, removed, added });
  }
  return changes;
}

export function traceDockEvent(event: Record<string, unknown>): void {
  if (!DEV_BUILD) return;
  try {
    void invoke("app_surface_probe_report", { report: { dockZones: event } }).catch(() => undefined);
  } catch {
    // Outside the native shell there is no log to write to.
  }
}

export function traceDockZones(
  cause: string,
  before: { zones: DockZonesMap; activeWorkspaceId: string },
  after: { zones: DockZonesMap; activeWorkspaceId: string },
): void {
  if (!DEV_BUILD || before.zones === after.zones) return;
  const changes = dockZoneChanges(before.zones, after.zones);
  if (changes.length === 0 && before.activeWorkspaceId === after.activeWorkspaceId) return;
  traceDockEvent({ cause, from: before.activeWorkspaceId, to: after.activeWorkspaceId, changes });
}
