/** One ResizeObserver delivery split into phases: every subscriber reads before any subscriber writes. */
export interface LayoutPhases<T> {
  /** Reads layout only; the engine has just laid out, so these reads are free. */
  read(entries: readonly ResizeObserverEntry[]): T;
  write(value: T): void;
}

export interface LayoutObservation {
  observe(target: Element): void;
  unobserve(target: Element): void;
  disconnect(): void;
}

interface Subscriber {
  phases: LayoutPhases<unknown>;
  /** Content-box size last delivered per target, as each native observer would remember it. */
  reported: Map<Element, string>;
}

type SizedEntry = Pick<ResizeObserverEntry, "target" | "contentRect">;

const sizeKey = (rect: Pick<DOMRectReadOnly, "width" | "height">) => `${rect.width}x${rect.height}`;

/** Which subscribers receive which entries: those observing the target whose last delivered size differs. */
export function planLayoutDelivery<S extends { reported: Map<Element, string> }, E extends SizedEntry>(subscribers: Iterable<S>, entries: readonly E[]): [S, E[]][] {
  const plan: [S, E[]][] = [];
  for (const subscriber of subscribers) {
    const delivered: E[] = [];
    for (const entry of entries) {
      const last = subscriber.reported.get(entry.target);
      if (last === undefined) continue;
      const size = sizeKey(entry.contentRect);
      if (last === size) continue;
      subscriber.reported.set(entry.target, size);
      delivered.push(entry);
    }
    if (delivered.length) plan.push([subscriber, delivered]);
  }
  return plan;
}

/** Runs every read, then every write; a throwing subscriber is reported without stopping the others. */
export function runLayoutPhases<T>(plan: readonly [LayoutPhases<T>, readonly ResizeObserverEntry[]][], report: (error: unknown) => void = reportLater) {
  const reads: [LayoutPhases<T>, T][] = [];
  for (const [phases, entries] of plan) {
    try { reads.push([phases, phases.read(entries)]); } catch (error) { report(error); }
  }
  for (const [phases, value] of reads) {
    try { phases.write(value); } catch (error) { report(error); }
  }
}

function reportLater(error: unknown) {
  queueMicrotask(() => { throw error; });
}

const UNREPORTED = "";

class LayoutDispatcher {
  private readonly subscribers = new Set<Subscriber>();
  private readonly observed = new Map<Element, number>();
  private readonly observer: ResizeObserver;

  constructor(Observer: typeof ResizeObserver) {
    this.observer = new Observer((entries) => {
      const plan = planLayoutDelivery(this.subscribers, entries);
      runLayoutPhases(plan.map(([subscriber, delivered]) => [subscriber.phases, delivered]));
    });
  }

  subscribe(phases: LayoutPhases<unknown>): LayoutObservation {
    const subscriber: Subscriber = { phases, reported: new Map() };
    const unobserve = (target: Element) => {
      if (!subscriber.reported.delete(target)) return;
      if (subscriber.reported.size === 0) this.subscribers.delete(subscriber);
      const count = (this.observed.get(target) ?? 1) - 1;
      if (count > 0) { this.observed.set(target, count); return; }
      this.observed.delete(target);
      this.observer.unobserve(target);
    };
    return {
      observe: (target) => {
        if (subscriber.reported.has(target)) return;
        // Like a native observer, a disconnected observation observes again; only observing subscribers are held.
        this.subscribers.add(subscriber);
        subscriber.reported.set(target, UNREPORTED);
        const count = this.observed.get(target) ?? 0;
        this.observed.set(target, count + 1);
        // A fresh observation delivers the current size before paint; other subscribers skip the unchanged size.
        if (count > 0) this.observer.unobserve(target);
        this.observer.observe(target);
      },
      unobserve,
      disconnect: () => {
        for (const target of [...subscriber.reported.keys()]) unobserve(target);
      },
    };
  }
}

const dispatchers = new WeakMap<typeof ResizeObserver, LayoutDispatcher>();

/** Observes content-box resizes through one shared ResizeObserver; null where the engine has none. */
export function observeLayout<T>(phases: LayoutPhases<T>): LayoutObservation | null {
  const Observer = globalThis.ResizeObserver;
  if (typeof Observer !== "function") return null;
  let dispatcher = dispatchers.get(Observer);
  if (!dispatcher) {
    dispatcher = new LayoutDispatcher(Observer);
    dispatchers.set(Observer, dispatcher);
  }
  return dispatcher.subscribe(phases as LayoutPhases<unknown>);
}
