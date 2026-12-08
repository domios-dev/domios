/** Viewport-relative rectangle in CSS pixels, as getBoundingClientRect reports it. */
export interface CssRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Window-client-relative rectangle in whole device pixels, as the native webview is placed. */
export interface PhysicalRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Edges snap independently so adjacent slots share a device-pixel boundary without gaps or overlap. */
export function snapToDevicePixels(rect: CssRect, devicePixelRatio: number): PhysicalRect {
  const dpr = Number.isFinite(devicePixelRatio) && devicePixelRatio > 0 ? devicePixelRatio : 1;
  const left = Math.round(rect.x * dpr);
  const top = Math.round(rect.y * dpr);
  const right = Math.round((rect.x + rect.width) * dpr);
  const bottom = Math.round((rect.y + rect.height) * dpr);
  return { x: left, y: top, width: Math.max(0, right - left), height: Math.max(0, bottom - top) };
}

function rectsIntersect(a: CssRect, b: CssRect): boolean {
  return (
    Math.min(a.x + a.width, b.x + b.width) > Math.max(a.x, b.x) &&
    Math.min(a.y + a.height, b.y + b.height) > Math.max(a.y, b.y)
  );
}

/** A still shows a slot undistorted only at the size it was taken for. */
export function stillFitsSlot(stillSize: { width: number; height: number } | undefined, rect: CssRect): boolean {
  return stillSize !== undefined && Math.abs(stillSize.width - rect.width) < 0.5 && Math.abs(stillSize.height - rect.height) < 0.5;
}

export function sameCssRect(a: CssRect | null, b: CssRect | null, epsilon = 0.01): boolean {
  if (a === null || b === null) return a === b;
  return (
    Math.abs(a.x - b.x) < epsilon &&
    Math.abs(a.y - b.y) < epsilon &&
    Math.abs(a.width - b.width) < epsilon &&
    Math.abs(a.height - b.height) < epsilon
  );
}

/** A host layer that can sit above an app slot: an overlay (z = Infinity) or another app's chrome. */
export interface HostLayer {
  rect: CssRect;
  z: number;
  /** Owner surface key, so a slot never counts its own chrome as covering itself. */
  ownerKey?: string;
}

export interface SurfacePresentationInput {
  key: string;
  slotRect: CssRect | null;
  visible: boolean;
  z: number;
  layers: readonly HostLayer[];
  /** The host draws over the whole slot on purpose (area ask, crash notice, runtime gate). */
  hostCover: boolean;
  /** The slot moved during an active pointer or animation interaction. */
  moving: boolean;
}

/**
 * live: the native webview shows at the slot. covered: a host layer overlaps the slot, so the
 * webview hides and the host shows its last snapshot. hidden: nothing of the app is on screen.
 */
export type SurfacePresentation =
  | { kind: "hidden" }
  | { kind: "covered"; rect: CssRect; reason: "overlay" | "host" | "moving" }
  | { kind: "live"; rect: CssRect };

export function decideSurfacePresentation(input: SurfacePresentationInput): SurfacePresentation {
  const rect = input.slotRect;
  if (!input.visible || rect === null || rect.width < 1 || rect.height < 1) return { kind: "hidden" };
  if (input.hostCover) return { kind: "covered", rect, reason: "host" };
  const overlapped = input.layers.some(
    (layer) => layer.ownerKey !== input.key && layer.z > input.z && rectsIntersect(layer.rect, rect),
  );
  if (overlapped) return { kind: "covered", rect, reason: "overlay" };
  if (input.moving) return { kind: "covered", rect, reason: "moving" };
  return { kind: "live", rect };
}

/**
 * A surface shown again after being hidden waits one host frame: the native show must not land
 * before the host has painted the frame that contains its slot (a workspace or tab switch).
 */
export function revealStep(input: { wasHidden: boolean; decidedLive: boolean; armed: boolean }): {
  hold: boolean;
  armed: boolean;
} {
  if (!input.decidedLive || !input.wasHidden) return { hold: false, armed: false };
  return input.armed ? { hold: false, armed: false } : { hold: true, armed: true };
}

export interface StackingCandidate {
  key: string;
  rect: CssRect | null;
  z: number;
  /** Decided live this frame after being hidden or covered. */
  goingLive: boolean;
  /** Still live on screen while its covering snapshot is taken. */
  covering: boolean;
}

/**
 * Native webviews do not stack like host z-order, so a surface never goes live over a lower one
 * that is still on screen while being snapshotted; it waits until that one is covered.
 */
export function surfacesHeldOverCovering(candidates: readonly StackingCandidate[]): Set<string> {
  const held = new Set<string>();
  for (const candidate of candidates) {
    const rect = candidate.rect;
    if (!candidate.goingLive || rect === null) continue;
    const overLowerCovering = candidates.some(
      (other) =>
        other.covering && other.key !== candidate.key && other.z < candidate.z && other.rect !== null && rectsIntersect(other.rect, rect),
    );
    if (overLowerCovering) held.add(candidate.key);
  }
  return held;
}

/**
 * What the native side needs per surface: placement and visibility. Native stacking never shows,
 * because a surface under a higher app's chrome is covered (snapshot) rather than live.
 */
export interface NativeSurfaceSyncEntry {
  key: string;
  bounds: PhysicalRect;
  visible: boolean;
}

export function syncEntryFor(
  key: string,
  presentation: SurfacePresentation,
  devicePixelRatio: number,
  previous: NativeSurfaceSyncEntry | undefined,
): NativeSurfaceSyncEntry {
  if (presentation.kind === "live") {
    return { key, bounds: snapToDevicePixels(presentation.rect, devicePixelRatio), visible: true };
  }
  // A covered slot at rest moves its hidden webview there once, so its still has the slot's size.
  if (presentation.kind === "covered" && presentation.reason !== "moving") {
    return { key, bounds: snapToDevicePixels(presentation.rect, devicePixelRatio), visible: false };
  }
  // A hidden or moving webview keeps its bounds: resizing it per frame makes WebKit relayout and
  // repaint a page nobody sees (a busy one stalls the host). Going live moves it, then shows it.
  const bounds =
    previous?.bounds ??
    (presentation.kind === "covered" ? snapToDevicePixels(presentation.rect, devicePixelRatio) : { x: 0, y: 0, width: 0, height: 0 });
  return { key, bounds, visible: false };
}

function sameEntry(a: NativeSurfaceSyncEntry, b: NativeSurfaceSyncEntry): boolean {
  return (
    a.visible === b.visible &&
    a.bounds.x === b.bounds.x &&
    a.bounds.y === b.bounds.y &&
    a.bounds.width === b.bounds.width &&
    a.bounds.height === b.bounds.height
  );
}

/** Only entries whose native state changes cross the IPC boundary; one batch per frame. */
export function changedSyncEntries(
  previous: ReadonlyMap<string, NativeSurfaceSyncEntry>,
  next: readonly NativeSurfaceSyncEntry[],
): NativeSurfaceSyncEntry[] {
  return next.filter((entry) => {
    const prior = previous.get(entry.key);
    return prior === undefined || !sameEntry(prior, entry);
  });
}

/** Mounted keys absent from this frame's slots are destroyed; a remount within the frame keeps its webview. */
export function orphanedSurfaceKeys(
  mounted: Iterable<string>,
  presentInFrame: ReadonlySet<string>,
): string[] {
  const orphaned: string[] = [];
  for (const key of mounted) {
    if (!presentInFrame.has(key)) orphaned.push(key);
  }
  return orphaned;
}

export interface LivenessConfig {
  intervalMs: number;
  /** Consecutive unanswered pings that make a surface hung. */
  missLimit: number;
}

export interface LivenessState {
  /** The oldest ping still unanswered; any answer to it or a later ping clears it. */
  outstanding: { seq: number; sentAt: number } | null;
  missed: number;
  lastSeq: number;
  lastTickAt: number;
}

export type LivenessAction = { kind: "ping"; seq: number } | { kind: "hung" };

export function startLiveness(now: number, lastSeq = 0): LivenessState {
  return { outstanding: null, missed: 0, lastSeq, lastTickAt: now };
}

/**
 * One watchdog tick. Only time with a ping outstanding counts. A tick far later than the interval
 * means the host itself was suspended (sleep, App Nap, a throttled timer), so it starts over.
 */
export function livenessTick(state: LivenessState, now: number, config: LivenessConfig): { state: LivenessState; action: LivenessAction } {
  const suspended = now - state.lastTickAt > config.intervalMs * 2;
  const pingAnswerable = state.outstanding !== null && now - state.outstanding.sentAt >= config.intervalMs / 2;
  const missed = suspended ? 0 : pingAnswerable ? state.missed + 1 : state.missed;
  if (missed >= config.missLimit) {
    return { state: startLiveness(now, state.lastSeq), action: { kind: "hung" } };
  }
  const seq = state.lastSeq + 1;
  const outstanding = suspended || state.outstanding === null ? { seq, sentAt: now } : state.outstanding;
  return { state: { outstanding, missed, lastSeq: seq, lastTickAt: now }, action: { kind: "ping", seq } };
}

/** An answer: `seq` from an alive message, null for a page load (which proves the page runs). */
export function livenessAnswered(state: LivenessState, seq: number | null): LivenessState {
  if (state.outstanding === null) return state;
  if (seq !== null && seq < state.outstanding.seq) return state;
  return { ...state, outstanding: null, missed: 0 };
}

export function nativeSurfaceKey(appId: string, peerId: string | null): string {
  return `${peerId ?? "self"}:${appId}`;
}
