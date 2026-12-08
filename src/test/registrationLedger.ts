// Live registrations of listeners, observers and timers, each named by the source frame that created it.
// A mount/unmount cycle that leaves any of them live is a leak with that name.

export type RegistrationKind = "listener" | "IntersectionObserver" | "ResizeObserver" | "MutationObserver" | "interval" | "timeout";

export interface RegistrationLedger {
  /** Live registrations per `kind @ creator`. */
  live(): Map<string, number>;
  /** Registrations created per kind since install (released or not). */
  created(): Map<RegistrationKind, number>;
  /** Registrations created per `kind @ creator` since install (released or not): churn shows up here. */
  createdByName(): Map<string, number>;
  restore(): void;
}

const OWN_FRAME = /registrationLedger|node_modules|node:internal|<anonymous>/;

function creator(): string {
  const frames = (new Error().stack ?? "").split("\n").slice(1);
  const frame = frames.find(line => !OWN_FRAME.test(line) && /[\\/]src[\\/]|[\\/]packages[\\/]/.test(line));
  if (!frame) return "unknown";
  const match = /(?:at\s+(\S+)\s+\()?.*?[\\/]((?:src|packages)[\\/][^?:)]+)(?:\?[^:)]*)?:(\d+)/.exec(frame);
  return match ? `${match[2].replace(/\\/g, "/")}:${match[3]}${match[1] ? ` (${match[1]})` : ""}` : frame.trim();
}

type Restore = () => void;

export function installRegistrationLedger(win: Window & typeof globalThis = window as Window & typeof globalThis): RegistrationLedger {
  const live = new Map<object | number, { kind: RegistrationKind; name: string }>();
  const created = new Map<RegistrationKind, number>();
  const restores: Restore[] = [];
  const createdByName = new Map<string, number>();
  const add = (key: object | number, kind: RegistrationKind) => {
    const name = creator();
    live.set(key, { kind, name });
    created.set(kind, (created.get(kind) ?? 0) + 1);
    createdByName.set(`${kind} @ ${name}`, (createdByName.get(`${kind} @ ${name}`) ?? 0) + 1);
  };

  const listenerKeys = new WeakMap<EventTarget, Map<string, object>>();
  const listenerKey = (target: EventTarget, type: string, listener: unknown, options: unknown) => {
    const capture = typeof options === "boolean" ? options : Boolean((options as { capture?: boolean } | undefined)?.capture);
    let byTarget = listenerKeys.get(target);
    if (!byTarget) listenerKeys.set(target, byTarget = new Map());
    const id = `${type}|${capture}`;
    let perListener = byTarget.get(id) as WeakMap<object, object> | undefined;
    if (!perListener) byTarget.set(id, perListener = new WeakMap());
    let key = perListener.get(listener as object);
    if (!key) perListener.set(listener as object, key = { type });
    return key;
  };
  // happy-dom's window (the test global) carries its own bound listener methods ahead of EventTarget.prototype.
  const prototypes = new Set<EventTarget>([win.EventTarget.prototype]);
  if (globalThis.EventTarget) prototypes.add(globalThis.EventTarget.prototype);
  for (const scope of [win, globalThis] as EventTarget[]) if (Object.prototype.hasOwnProperty.call(scope, "addEventListener")) prototypes.add(scope);
  for (const proto of prototypes) {
    const originalAdd = proto.addEventListener;
    const originalRemove = proto.removeEventListener;
    proto.addEventListener = function (this: EventTarget, type: string, listener: unknown, options?: unknown) {
      if (listener && (typeof listener === "function" || typeof listener === "object")) {
        const key = listenerKey(this, type, listener, options);
        if (!live.has(key)) add(key, "listener");
      }
      return originalAdd.call(this, type, listener as EventListener, options as AddEventListenerOptions);
    };
    proto.removeEventListener = function (this: EventTarget, type: string, listener: unknown, options?: unknown) {
      if (listener && (typeof listener === "function" || typeof listener === "object")) live.delete(listenerKey(this, type, listener, options));
      return originalRemove.call(this, type, listener as EventListener, options as EventListenerOptions);
    };
    restores.push(() => { proto.addEventListener = originalAdd; proto.removeEventListener = originalRemove; });
  }

  for (const kind of ["IntersectionObserver", "ResizeObserver", "MutationObserver"] as const) {
    const scopes = [win as unknown as Record<string, unknown>, globalThis as unknown as Record<string, unknown>];
    const Native = (scopes.find(scope => typeof scope[kind] === "function")?.[kind]) as (new (...args: unknown[]) => object) | undefined;
    // An observer is live from its first observe() until disconnect(); an unobserved instance retains nothing.
    class Counted {
      #inner: { observe?: (...a: unknown[]) => void; unobserve?: (...a: unknown[]) => void; disconnect?: () => void; takeRecords?: () => unknown[] } | null;
      #name = creator();
      constructor(...args: unknown[]) { this.#inner = Native ? new Native(...args) as never : null; }
      observe(...args: unknown[]) {
        if (!live.has(this)) { live.set(this, { kind, name: this.#name }); created.set(kind, (created.get(kind) ?? 0) + 1); }
        this.#inner?.observe?.(...args);
      }
      unobserve(...args: unknown[]) { this.#inner?.unobserve?.(...args); }
      disconnect() { live.delete(this); this.#inner?.disconnect?.(); }
      takeRecords() { return this.#inner?.takeRecords?.() ?? []; }
    }
    const previous = scopes.map(scope => [scope, scope[kind]] as const);
    for (const scope of scopes) Object.defineProperty(scope, kind, { configurable: true, writable: true, value: Counted });
    restores.push(() => { for (const [scope, value] of previous) Object.defineProperty(scope, kind, { configurable: true, writable: true, value }); });
  }

  const timerScopes = new Set<Record<string, unknown>>([win as unknown as Record<string, unknown>, globalThis as unknown as Record<string, unknown>]);
  for (const scope of timerScopes) {
    const setI = scope.setInterval as typeof setInterval;
    const clearI = scope.clearInterval as typeof clearInterval;
    const setT = scope.setTimeout as typeof setTimeout;
    const clearT = scope.clearTimeout as typeof clearTimeout;
    const id = (handle: unknown) => (typeof handle === "object" && handle ? handle : Number(handle)) as object | number;
    scope.setInterval = (handler: (...a: unknown[]) => void, ms?: number, ...rest: unknown[]) => {
      const handle = setI(handler, ms, ...rest);
      add(id(handle), "interval");
      return handle;
    };
    scope.clearInterval = (handle: unknown) => { live.delete(id(handle)); return clearI(handle as never); };
    scope.setTimeout = (handler: (...a: unknown[]) => void, ms?: number, ...rest: unknown[]) => {
      let key: object | number = 0;
      const handle = setT((...args: unknown[]) => { live.delete(key); handler(...args); }, ms, ...rest);
      key = id(handle);
      add(key, "timeout");
      return handle;
    };
    scope.clearTimeout = (handle: unknown) => { live.delete(id(handle)); return clearT(handle as never); };
    restores.push(() => { Object.assign(scope, { setInterval: setI, clearInterval: clearI, setTimeout: setT, clearTimeout: clearT }); });
  }

  return {
    live() {
      const out = new Map<string, number>();
      for (const { kind, name } of live.values()) out.set(`${kind} @ ${name}`, (out.get(`${kind} @ ${name}`) ?? 0) + 1);
      return out;
    },
    created: () => new Map(created),
    createdByName: () => new Map(createdByName),
    restore() { for (const restore of restores.reverse()) restore(); live.clear(); },
  };
}

/** Entries whose live count grew from `before` to `after`, with the growth. */
export function ledgerGrowth(before: ReadonlyMap<string, number>, after: ReadonlyMap<string, number>): Map<string, number> {
  const growth = new Map<string, number>();
  for (const [key, count] of after) {
    const delta = count - (before.get(key) ?? 0);
    if (delta > 0) growth.set(key, delta);
  }
  return growth;
}
