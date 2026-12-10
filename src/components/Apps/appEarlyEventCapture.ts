import { listen, type UnlistenFn } from "../../lib/bridge";
import {
  BoundedAppEventReplay,
  REPLAYED_APP_EVENTS,
  isReplayedAppEvent,
  type ReplayedAppEvent,
} from "./appEventReplayModel";

interface CaptureSlot {
  /** Armed surface keys waiting for their first subscriber for this event -> appId. */
  armed: Map<string, string>;
  /** Live subscriber refcount per surface key for this event. */
  subscribed: Map<string, number>;
  unlisten: UnlistenFn | null;
  pending: boolean;
  generation: number;
}

const replay = new BoundedAppEventReplay();
const slots = new Map<ReplayedAppEvent, CaptureSlot>(
  REPLAYED_APP_EVENTS.map((event) => [
    event,
    {
      armed: new Map(),
      subscribed: new Map(),
      unlisten: null,
      pending: false,
      generation: 0,
    },
  ]),
);

function eventAppId(payload: unknown): string | null {
  if (typeof payload !== "object" || payload === null) return null;
  const appId = (payload as { app_id?: unknown }).app_id;
  return typeof appId === "string" && appId.length > 0 ? appId : null;
}

function ensureSlotListener(event: ReplayedAppEvent, slot: CaptureSlot): void {
  if (slot.armed.size === 0 || slot.unlisten !== null || slot.pending) return;
  slot.pending = true;
  const generation = ++slot.generation;
  void listen<unknown>(event, (received) => {
    const payloadAppId = eventAppId(received.payload);
    if (!payloadAppId) return;
    const now = Date.now();
    for (const [key, appId] of slot.armed.entries()) {
      if (appId === payloadAppId && !(slot.subscribed.get(key) ?? 0)) {
        replay.record(key, event, received.payload, now);
      }
    }
  }).then(
    (release) => {
      if (slot.generation !== generation || slot.armed.size === 0) {
        if (slot.generation === generation) slot.pending = false;
        release();
        return;
      }
      slot.pending = false;
      slot.unlisten = release;
    },
    () => {
      if (slot.generation === generation) slot.pending = false;
    },
  );
}

function releaseSlotListenerIfIdle(slot: CaptureSlot): void {
  if (slot.armed.size > 0) return;
  slot.generation += 1;
  slot.pending = false;
  const release = slot.unlisten;
  slot.unlisten = null;
  release?.();
}

/**
 * Starts bounded capture for `key`/`appId` on events that do not yet have a live subscriber.
 * Safe to call repeatedly (placement arrival and native surface mount); no-op when already live.
 */
export function armEarlyAppEventCapture(key: string, appId: string): void {
  for (const [event, slot] of slots.entries()) {
    if ((slot.subscribed.get(key) ?? 0) > 0) continue;
    slot.armed.set(key, appId);
    ensureSlotListener(event, slot);
  }
}

/**
 * Marks `(key, event)` live, releases its capture listener if no other key is waiting, and
 * returns any buffered events in arrival order for immediate delivery.
 */
export function claimEarlyAppEvents(key: string, event: string): unknown[] {
  if (!isReplayedAppEvent(event)) return [];
  const slot = slots.get(event);
  if (!slot) return [];
  slot.subscribed.set(key, (slot.subscribed.get(key) ?? 0) + 1);
  slot.armed.delete(key);
  releaseSlotListenerIfIdle(slot);
  return replay.drain(key, event, Date.now());
}

/** Releases one live subscriber reference for `(key, event)`. */
export function releaseEarlyAppEventSubscription(key: string, event: string): void {
  if (!isReplayedAppEvent(event)) return;
  const slot = slots.get(event);
  if (!slot) return;
  const next = (slot.subscribed.get(key) ?? 0) - 1;
  if (next > 0) slot.subscribed.set(key, next);
  else slot.subscribed.delete(key);
}

/** Drops any unconsumed capture and buffered events for `key` (surface closed/unmounted). */
export function disarmEarlyAppEventCapture(key: string): void {
  for (const slot of slots.values()) {
    slot.armed.delete(key);
    releaseSlotListenerIfIdle(slot);
  }
  replay.clearScope(key);
}

export function __resetEarlyAppEventCaptureForTest(): void {
  for (const slot of slots.values()) {
    slot.armed.clear();
    slot.subscribed.clear();
    releaseSlotListenerIfIdle(slot);
  }
  replay.clear();
}
