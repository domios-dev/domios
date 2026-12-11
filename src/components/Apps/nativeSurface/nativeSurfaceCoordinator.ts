/**
 * Native app surfaces: placement and layering for apps that render in native child webviews.
 *
 * Layering rule. A native webview always paints above the host page, so the host never lets one
 * stay live under host UI. A surface is "covered" while any of these intersects its slot:
 * - a body-level element (portals: menus, popovers, dialogs, drag ghosts, tear-off previews),
 * - an in-tree element marked `data-host-layer` (toasts),
 * - the chrome of a higher app window (a floating app over a docked one),
 * - host cover (area Ask, "stopped · Reload"), or a move or resize of the slot in progress.
 * Covering takes a snapshot of the live webview first, then hides the webview and shows the
 * snapshot in the slot, so the swap is invisible; the webview goes live again once the cover ends.
 * A surface covered straight from hidden or under a drag gets its still once nothing moves; a
 * still is retaken when the slot size changes or the app's frame loads.
 * Host UI that floats above app slots without a portal must carry `data-host-layer`.
 */
import {
  mountNativeSurface,
  syncNativeSurfaces,
  unmountNativeSurface,
  type MountNativeSurfaceParams,
} from "./nativeSurfaceIpc";
import { closeSurfaceDaemonRelay } from "./nativeSurfaceDaemonHost";
import {
  changedSyncEntries,
  decideSurfacePresentation,
  orphanedSurfaceKeys,
  sameCssRect,
  revealStep,
  stillFitsSlot,
  surfacesHeldOverCovering,
  syncEntryFor,
  type CssRect,
  type HostLayer,
  type NativeSurfaceSyncEntry,
  type SurfacePresentation,
} from "./nativeSurfaceModel";

/** Marks a host element that may float above app slots while it is laid out (toasts, floating panels). */
const HOST_LAYER_ATTRIBUTE = "data-host-layer";
/** Opts a body-level element out of overlay tracking (e.g. a permanent, transparent portal root). */
const HOST_LAYER_IGNORE_ATTRIBUTE = "data-host-layer-ignore";

export type CoverPhase = "live" | "covering" | "covered" | "hidden";

interface NativeSurfaceRegistration {
  key: string;
  slot: HTMLElement;
  /** Read per pass: an ancestor's ref is attached only after this slot's layout effect registers. */
  getChrome: () => HTMLElement | null;
  getZ: () => number;
  isVisible: () => boolean;
  hasHostCover: () => boolean;
  /** Takes a snapshot of the live webview and shows it in the slot; resolves either way. */
  captureSnapshot: () => Promise<void>;
  /** The still no longer fits the slot; the slot shows its background until a new one arrives. */
  dropSnapshot: () => void;
  onPresentation: (presentation: SurfacePresentation, phase: CoverPhase) => void;
  /** The live webview is placed and visible again, so a covering snapshot may go. */
  onLiveApplied: () => void;
  onMountError: (message: string) => void;
}

interface KeyState {
  phase: CoverPhase;
  previousRect: CssRect | null;
}

interface DecidedSurface {
  registration: NativeSurfaceRegistration;
  state: KeyState;
  presentation: SurfacePresentation;
  previousPhase: CoverPhase;
  z: number;
}

/** A busy or hung page answers a snapshot late; host UI never waits longer than this for it. */
const COVER_SNAPSHOT_DEADLINE_MS = 120;

function coverDeadline(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, COVER_SNAPSHOT_DEADLINE_MS));
}

function rectOf(element: Element): CssRect {
  const rect = element.getBoundingClientRect();
  return { x: rect.left, y: rect.top, width: rect.width, height: rect.height };
}

function hasArea(rect: CssRect): boolean {
  return rect.width >= 1 && rect.height >= 1;
}

/** Portal wrappers are often zero-sized with fixed children; their children carry the geometry. */
function overlayRects(element: Element): CssRect[] {
  const own = rectOf(element);
  if (hasArea(own)) return [own];
  const rects: CssRect[] = [];
  for (const child of Array.from(element.children)) {
    const rect = rectOf(child);
    if (hasArea(rect)) rects.push(rect);
  }
  return rects;
}

/**
 * One host-wide pass per animation frame measures every app slot and host layer, decides each
 * surface's presentation, and sends only changed native placements in a single batch.
 */
export class NativeSurfaceCoordinator {
  private readonly registrations = new Map<string, NativeSurfaceRegistration>();
  private readonly states = new Map<string, KeyState>();
  private readonly mounted = new Set<string>();
  private readonly ready = new Set<string>();
  private readonly pendingOrphans = new Set<string>();
  private readonly lastSent = new Map<string, NativeSurfaceSyncEntry>();
  private readonly movedDuringInteraction = new Set<string>();
  private readonly awaitingLive = new Set<string>();
  private readonly revealArmed = new Set<string>();
  /** Covered without a still (from hidden, or under a drag): one is taken once things are at rest. */
  private readonly stillWanted = new Set<string>();
  /** One capture per surface at a time; a request meanwhile is taken after it (content-ready). */
  private readonly capturing = new Set<string>();
  /** Slot size each surface's last still was requested at. */
  private readonly stillSize = new Map<string, { width: number; height: number }>();
  /** Shell commands run concurrently, so a mount waits for the same key's unmount to finish. */
  private readonly unmounting = new Map<string, Promise<void>>();
  /** The newest mount of each key; an older mount's late result must not touch the newer one. */
  private readonly mountTokens = new Map<string, number>();
  private nextMountToken = 0;
  private frame: number | null = null;
  private flushQueued = false;
  private pointerActive = false;
  private activeAnimations = 0;
  private installed = false;
  private resizeObserver: ResizeObserver | null = null;
  private bodyObserver: MutationObserver | null = null;
  private overlayObserver: MutationObserver | null = null;
  private readonly observedLayers = new Set<Element>();

  register(registration: NativeSurfaceRegistration, mount: MountNativeSurfaceParams): void {
    this.install();
    this.registrations.set(registration.key, registration);
    this.pendingOrphans.delete(registration.key);
    // A new slot instance starts without a still, whatever the previous one showed.
    this.stillSize.delete(registration.key);
    this.stillWanted.add(registration.key);
    this.resizeObserver?.observe(registration.slot);
    if (!this.mounted.has(registration.key)) this.mount(mount);
    this.invalidate();
  }

  unregister(key: string, slot: HTMLElement): void {
    const current = this.registrations.get(key);
    if (current?.slot !== slot) return;
    this.registrations.delete(key);
    this.resizeObserver?.unobserve(slot);
    // A remount within the same frame (mode switch, re-dock) reclaims the webview before the pass.
    this.pendingOrphans.add(key);
    this.invalidate();
  }

  /** Destroys and recreates one surface's webview, e.g. after its web process stopped. */
  recreate(mount: MountNativeSurfaceParams): void {
    const key = mount.key;
    const willRemount = this.registrations.has(key);
    this.forget(key);
    this.unmount(key, willRemount);
    if (willRemount) this.mount(mount);
  }

  private unmount(key: string, preserveCapture = false): void {
    const previous = this.unmounting.get(key) ?? Promise.resolve();
    const done = previous
      .then(() => (preserveCapture ? unmountNativeSurface(key, { preserveCapture: true }) : unmountNativeSurface(key)))
      .catch(() => undefined);
    this.unmounting.set(key, done);
    void done.then(() => {
      if (this.unmounting.get(key) === done) this.unmounting.delete(key);
    });
  }

  /** Runs the pass before the host paints, so a switched-away app never lingers over the next view. */
  flushBeforePaint(): void {
    if (this.flushQueued) return;
    this.flushQueued = true;
    queueMicrotask(() => {
      this.flushQueued = false;
      if (this.frame !== null) {
        cancelAnimationFrame(this.frame);
        this.frame = null;
      }
      this.runPass();
    });
  }

  invalidate(): void {
    if (this.frame !== null || typeof requestAnimationFrame !== "function") return;
    this.frame = requestAnimationFrame(() => {
      this.frame = null;
      this.runPass();
    });
  }

  private mount(params: MountNativeSurfaceParams): void {
    const key = params.key;
    this.mounted.add(key);
    const token = ++this.nextMountToken;
    this.mountTokens.set(key, token);
    const current = () => this.mountTokens.get(key) === token;
    const afterUnmount = this.unmounting.get(key) ?? Promise.resolve();
    afterUnmount
      .then(() => (current() ? mountNativeSurface(params) : undefined))
      .then(() => {
        if (!current()) return;
        // The new webview has no placement yet, whatever the previous one was sent.
        this.lastSent.delete(key);
        this.ready.add(key);
        this.invalidate();
      })
      .catch((error: unknown) => {
        if (!current()) return;
        this.mountTokens.delete(key);
        this.mounted.delete(key);
        closeSurfaceDaemonRelay(key);
        const message = error instanceof Error ? error.message : String(error);
        this.registrations.get(key)?.onMountError(message);
      });
  }

  private forget(key: string): void {
    this.mountTokens.delete(key);
    this.mounted.delete(key);
    this.ready.delete(key);
    this.lastSent.delete(key);
    this.states.delete(key);
    this.awaitingLive.delete(key);
    this.movedDuringInteraction.delete(key);
    this.stillWanted.delete(key);
    this.stillSize.delete(key);
  }

  /** The page changed in a way a covered surface's still cannot show (its app frame loaded). */
  requestStill(key: string): void {
    if (!this.registrations.has(key)) return;
    this.stillWanted.add(key);
    this.invalidate();
  }

  private get interactionActive(): boolean {
    return this.pointerActive || this.activeAnimations > 0;
  }

  private movesSlot(target: EventTarget | null): boolean {
    if (!(target instanceof Element)) return false;
    for (const registration of this.registrations.values()) {
      if (target === registration.slot || target.contains(registration.slot)) return true;
    }
    return false;
  }

  private install(): void {
    if (this.installed || typeof window === "undefined") return;
    this.installed = true;
    const invalidate = () => this.invalidate();
    this.resizeObserver = typeof ResizeObserver === "function" ? new ResizeObserver(invalidate) : null;
    this.overlayObserver = typeof MutationObserver === "function" ? new MutationObserver(invalidate) : null;
    if (typeof MutationObserver === "function") {
      this.bodyObserver = new MutationObserver(invalidate);
      this.bodyObserver.observe(document.body, { childList: true });
    }

    // The coordinator lives as long as the host page, so its listeners are never removed.
    const listen = <K extends keyof WindowEventMap>(type: K, handler: (event: WindowEventMap[K]) => void) => {
      window.addEventListener(type, handler, { capture: true, passive: true });
    };
    listen("resize", invalidate);
    listen("scroll", invalidate);
    const endPointer = () => {
      this.pointerActive = false;
      this.movedDuringInteraction.clear();
      this.invalidate();
    };
    listen("pointerdown", () => {
      this.pointerActive = true;
    });
    listen("pointermove", (event) => {
      if (!this.pointerActive) return;
      // A release over a native webview never reaches the host page; the next host move shows it.
      if (event.buttons === 0) endPointer();
      else this.invalidate();
    });
    listen("pointerup", endPointer);
    listen("pointercancel", endPointer);
    listen("blur", endPointer);

    const startAnimation = (event: Event) => {
      if (event instanceof AnimationEvent && typeof getComputedStyle === "function" && event.target instanceof Element) {
        if (getComputedStyle(event.target).animationIterationCount === "infinite") return;
      }
      if (!this.movesSlot(event.target)) return;
      this.activeAnimations += 1;
      this.invalidate();
    };
    const endAnimation = (event: Event) => {
      if (!this.movesSlot(event.target) || this.activeAnimations === 0) return;
      this.activeAnimations -= 1;
      if (this.activeAnimations === 0) this.movedDuringInteraction.clear();
      this.invalidate();
    };
    listen("transitionrun", startAnimation);
    listen("animationstart", startAnimation);
    listen("transitionend", endAnimation);
    listen("transitioncancel", endAnimation);
    listen("animationend", endAnimation);
    listen("animationcancel", endAnimation);
  }

  private observeLayer(element: Element): void {
    if (this.observedLayers.has(element)) return;
    this.observedLayers.add(element);
    this.resizeObserver?.observe(element);
    this.overlayObserver?.observe(element, { attributes: true, attributeFilter: ["style", "class", "hidden"], subtree: true, childList: true });
  }

  private collectLayers(): HostLayer[] {
    const layers: HostLayer[] = [];
    const root = document.getElementById("root");
    const seen = new Set<Element>();
    for (const child of Array.from(document.body.children)) {
      if (child === root || child.hasAttribute(HOST_LAYER_IGNORE_ATTRIBUTE)) continue;
      if (child instanceof HTMLScriptElement || child instanceof HTMLStyleElement) continue;
      seen.add(child);
      this.observeLayer(child);
      for (const rect of overlayRects(child)) layers.push({ rect, z: Infinity });
    }
    for (const element of Array.from(document.querySelectorAll(`[${HOST_LAYER_ATTRIBUTE}]`))) {
      seen.add(element);
      this.observeLayer(element);
      const raw = Number(element.getAttribute(HOST_LAYER_ATTRIBUTE));
      const z = Number.isFinite(raw) && element.getAttribute(HOST_LAYER_ATTRIBUTE) !== "" ? raw : Infinity;
      for (const rect of overlayRects(element)) layers.push({ rect, z });
    }
    for (const element of Array.from(this.observedLayers)) {
      if (seen.has(element)) continue;
      this.observedLayers.delete(element);
      this.resizeObserver?.unobserve(element);
    }
    for (const registration of this.registrations.values()) {
      const chrome = registration.getChrome();
      if (!chrome || !registration.isVisible()) continue;
      layers.push({ rect: rectOf(chrome), z: registration.getZ(), ownerKey: registration.key });
    }
    return layers;
  }

  private runPass(): void {
    for (const key of orphanedSurfaceKeys(this.pendingOrphans, new Set(this.registrations.keys()))) {
      this.forget(key);
      this.unmount(key);
    }
    this.pendingOrphans.clear();

    const layers = this.registrations.size > 0 ? this.collectLayers() : [];
    const dpr = window.devicePixelRatio || 1;
    const entries: NativeSurfaceSyncEntry[] = [];
    const becameLive: string[] = [];
    const decided: DecidedSurface[] = [];
    const stills: NativeSurfaceRegistration[] = [];

    for (const registration of this.registrations.values()) {
      const key = registration.key;
      const state = this.states.get(key) ?? { phase: "hidden" as CoverPhase, previousRect: null };
      this.states.set(key, state);
      const visible = registration.isVisible();
      const rect = visible ? rectOf(registration.slot) : null;
      if (this.interactionActive && rect && state.previousRect && !sameCssRect(rect, state.previousRect)) {
        this.movedDuringInteraction.add(key);
      }
      state.previousRect = rect;
      const z = registration.getZ();
      const presentation = decideSurfacePresentation({
        key,
        slotRect: rect,
        visible,
        z,
        layers,
        hostCover: registration.hasHostCover(),
        moving: this.interactionActive && this.movedDuringInteraction.has(key),
      });

      const previousPhase = state.phase;
      if (presentation.kind === "covered") {
        if (previousPhase === "live" && this.interactionActive && presentation.reason === "overlay") {
          // Something is being dragged over it: waiting for a snapshot would draw it over the drag.
          state.phase = "covered";
          this.stillWanted.add(key);
        } else if (previousPhase === "live") {
          state.phase = "covering";
          this.stillSize.set(key, { width: presentation.rect.width, height: presentation.rect.height });
          // Without a snapshot the slot shows its background while covered; it never stays live under host UI.
          const snapshot = registration.captureSnapshot().catch(() => undefined);
          void Promise.race([snapshot, coverDeadline()]).then(() => {
            if (state.phase !== "covering" || this.states.get(key) !== state) return;
            state.phase = "covered";
            this.invalidate();
          });
        } else if (previousPhase === "hidden") {
          state.phase = "covered";
          if (presentation.reason === "overlay") this.stillWanted.add(key);
        }
      } else {
        state.phase = presentation.kind;
        this.stillWanted.delete(key);
      }
      if (presentation.kind === "covered" && state.phase === "covered" && this.stillSize.has(key) && !stillFitsSlot(this.stillSize.get(key), presentation.rect)) {
        registration.dropSnapshot();
        this.stillSize.delete(key);
        this.stillWanted.add(key);
      }
      if (
        presentation.kind === "covered" &&
        state.phase === "covered" &&
        !this.interactionActive &&
        this.ready.has(key) &&
        !this.capturing.has(key) &&
        this.stillWanted.delete(key)
      ) {
        // Taken once this pass's bounds are applied; the hidden webview renders without a screen update.
        this.stillSize.set(key, { width: presentation.rect.width, height: presentation.rect.height });
        this.capturing.add(key);
        stills.push(registration);
      }
      decided.push({ registration, state, presentation, previousPhase, z });
    }

    const held = surfacesHeldOverCovering(
      decided.map(({ registration, state, presentation, previousPhase, z }) => ({
        key: registration.key,
        rect: presentation.kind === "hidden" ? null : presentation.rect,
        z,
        goingLive: state.phase === "live" && (previousPhase === "hidden" || previousPhase === "covered"),
        covering: state.phase === "covering",
      })),
    );

    for (const { registration, state, presentation: decidedPresentation, previousPhase } of decided) {
      const key = registration.key;
      let presentation = decidedPresentation;
      const reveal = revealStep({
        wasHidden: previousPhase === "hidden",
        decidedLive: presentation.kind === "live",
        armed: this.revealArmed.has(key),
      });
      if (reveal.armed) this.revealArmed.add(key);
      else this.revealArmed.delete(key);
      if (reveal.hold) this.invalidate();
      if ((held.has(key) || reveal.hold) && presentation.kind === "live") {
        state.phase = previousPhase;
        presentation = { kind: "covered", rect: presentation.rect, reason: "overlay" };
      }
      if (state.phase === "live" && previousPhase !== "live") becameLive.push(key);
      registration.onPresentation(presentation, state.phase);

      if (!this.ready.has(key)) continue;
      // While the snapshot is being taken the webview stays on screen, so it can be captured.
      const shown: SurfacePresentation =
        state.phase === "covering" && presentation.kind === "covered"
          ? { kind: "live", rect: presentation.rect }
          : presentation;
      entries.push(syncEntryFor(key, shown, dpr, this.lastSent.get(key)));
    }

    const changed = changedSyncEntries(this.lastSent, entries);
    for (const entry of changed) this.lastSent.set(entry.key, entry);
    for (const key of becameLive) this.awaitingLive.add(key);
    const settleLive = () => {
      for (const key of Array.from(this.awaitingLive)) {
        if (this.states.get(key)?.phase !== "live" || !this.ready.has(key)) continue;
        this.awaitingLive.delete(key);
        this.registrations.get(key)?.onLiveApplied();
      }
    };
    const takeStills = () => {
      for (const registration of stills) {
        const key = registration.key;
        void registration
          .captureSnapshot()
          .catch(() => undefined)
          .then(() => {
            this.capturing.delete(key);
            if (this.stillWanted.has(key)) this.invalidate();
          });
      }
    };
    if (changed.length > 0) {
      void syncNativeSurfaces(changed, { width: window.innerWidth * dpr, height: window.innerHeight * dpr })
        .catch(() => undefined)
        .then(() => {
          takeStills();
          requestAnimationFrame(settleLive);
        });
    } else {
      takeStills();
      if (this.awaitingLive.size > 0) settleLive();
    }
    if (this.activeAnimations > 0) this.invalidate();
  }
}

export const nativeSurfaceCoordinator = new NativeSurfaceCoordinator();

/** Host code that shows or moves a layer the coordinator cannot observe calls this. */
export function invalidateNativeSurfaces(): void {
  nativeSurfaceCoordinator.invalidate();
}
