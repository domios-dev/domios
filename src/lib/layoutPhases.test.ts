import assert from "node:assert/strict";
import { test } from "node:test";
import { observeLayout, planLayoutDelivery, runLayoutPhases } from "./layoutPhases";

const element = (name: string) => ({ name }) as unknown as Element;
const entry = (target: Element, width: number, height = 10) => ({ target, contentRect: { width, height } as DOMRectReadOnly }) as ResizeObserverEntry;

test("an entry reaches a subscriber that observes its target with a new size, once per size", () => {
  const a = element("a"), b = element("b");
  const first = { reported: new Map([[a, ""], [b, ""]]) };
  const second = { reported: new Map([[b, "5x10"]]) };
  const plan = planLayoutDelivery([first, second], [entry(a, 5), entry(b, 5)]);
  assert.deepEqual(plan.map(([subscriber, entries]) => [subscriber, entries.map((e) => e.target)]), [[first, [a, b]]]);
  assert.deepEqual(planLayoutDelivery([first, second], [entry(a, 5)]), [], "an unchanged size is not delivered again");
  assert.equal(planLayoutDelivery([first, second], [entry(b, 6)]).length, 2);
});

test("every subscriber reads before any subscriber writes, and a throwing read spares the others", () => {
  const log: string[] = [];
  const phases = (name: string, fail = false) => ({
    read: () => { log.push(`read ${name}`); if (fail) throw new Error(name); return name; },
    write: (value: string) => { log.push(`write ${value}`); },
  });
  const failures: unknown[] = [];
  runLayoutPhases([[phases("one"), []], [phases("broken", true), []], [phases("two"), []]], (error) => failures.push(error));
  assert.deepEqual(log, ["read one", "read broken", "read two", "write one", "write two"]);
  assert.deepEqual(failures.map((error) => (error as Error).message), ["broken"]);
});

test("one shared observer redelivers a target only to the subscriber that newly observes it", () => {
  const observers: { callback: ResizeObserverCallback; targets: Element[] }[] = [];
  const previous = globalThis.ResizeObserver;
  globalThis.ResizeObserver = class {
    private readonly record: { callback: ResizeObserverCallback; targets: Element[] };
    constructor(callback: ResizeObserverCallback) { this.record = { callback, targets: [] }; observers.push(this.record); }
    observe(target: Element) { this.record.targets.push(target); }
    unobserve(target: Element) { this.record.targets = this.record.targets.filter((t) => t !== target); }
    disconnect() { this.record.targets = []; }
  } as unknown as typeof ResizeObserver;
  try {
    const target = element("shell");
    const seen: string[] = [];
    const subscribe = (name: string) => observeLayout({ read: (entries) => entries.length, write: (count) => seen.push(`${name}:${count}`) })!;
    const deliver = (width: number) => observers[0].callback(observers[0].targets.map((t) => entry(t, width)), {} as ResizeObserver);
    const first = subscribe("first");
    first.observe(target);
    deliver(100);
    const second = subscribe("second");
    second.observe(target);
    second.observe(target);
    deliver(100);
    assert.equal(observers.length, 1);
    assert.deepEqual(seen, ["first:1", "second:1"]);
    first.disconnect();
    deliver(120);
    assert.deepEqual(seen, ["first:1", "second:1", "second:1"]);
    first.observe(target);
    deliver(120);
    assert.equal(seen[seen.length - 1], "first:1", "a disconnected observation observes again");
    second.disconnect();
    first.disconnect();
    assert.deepEqual(observers[0].targets, []);
  } finally {
    globalThis.ResizeObserver = previous;
  }
});
