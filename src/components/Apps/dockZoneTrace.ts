import { invoke } from "@tauri-apps/api/core";
import { useEffect, useRef } from "react";
import { DEV_BUILD } from "../../lib/devBuild";
import { DOCK_ZONES, type DockZonesMap } from "./dockZoneModel";

/**
 * DEV diagnostics for a dock zone or floating app that loses an app without anyone closing it:
 * every change of zone membership, removed window entry or active workspace is logged with its cause.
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

interface TracedWindowState {
  zones: DockZonesMap;
  activeWorkspaceId: string;
  entries?: Readonly<Record<string, unknown>>;
}

/** Window entries (docked or floating apps) gone from `after`; floats are in no zone. */
export function removedWindowEntries(before: TracedWindowState, after: TracedWindowState): string[] {
  if (!before.entries || !after.entries || before.entries === after.entries) return [];
  const remaining = after.entries;
  return Object.keys(before.entries).filter((key) => !(key in remaining));
}

export function traceDockZones(cause: string, before: TracedWindowState, after: TracedWindowState): void {
  if (!DEV_BUILD) return;
  const removedEntries = removedWindowEntries(before, after);
  if (before.zones === after.zones && removedEntries.length === 0) return;
  const changes = dockZoneChanges(before.zones, after.zones);
  if (changes.length === 0 && removedEntries.length === 0 && before.activeWorkspaceId === after.activeWorkspaceId) return;
  traceDockEvent({
    cause,
    from: before.activeWorkspaceId,
    to: after.activeWorkspaceId,
    changes,
    ...(removedEntries.length > 0 ? { removedEntries } : {}),
  });
}

interface TracedEntry {
  surfaceKind: string;
  surfaceId: string;
  mode: string;
}

/**
 * Logs, on change, the docked or floating apps that have a window entry but no mounted surface
 * (no instance known for them) and those kept mounted only from their entry while a loaded feed
 * does not list them.
 */
export function useMountMembershipTrace(
  workspaceId: string | null,
  entries: Readonly<Record<string, TracedEntry>>,
  mountedAppIds: { has(appId: string): boolean },
  keptFromEntry: readonly string[],
): void {
  const traced = useRef("");
  useEffect(() => {
    if (!DEV_BUILD) return;
    const unmounted = Object.values(entries)
      .filter((entry) => entry.surfaceKind === "app" && (entry.mode === "docked" || entry.mode === "floating"))
      .filter((entry) => !mountedAppIds.has(entry.surfaceId))
      .map((entry) => entry.surfaceId)
      .sort();
    const signature = JSON.stringify([unmounted, keptFromEntry]);
    if (signature === traced.current) return;
    traced.current = signature;
    traceDockEvent({ cause: "mount-membership", workspace: workspaceId, unmounted, keptFromEntry });
  }, [workspaceId, entries, mountedAppIds, keptFromEntry]);
}
