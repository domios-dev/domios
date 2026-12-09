import { describe, expect, it } from "vitest";
import { leaveSettlement, settleLeave } from "./leaveSettlement";

describe("leaveSettlement", () => {
  it("waits only while a fade of the leaving property is live", () => {
    expect(leaveSettlement([{ property: "opacity", playState: "running" }], "opacity")).toBe("wait");
    expect(leaveSettlement([{ property: "opacity", playState: "paused" }], "opacity")).toBe("wait");
  });

  it("settles when no fade of that property runs", () => {
    expect(leaveSettlement([], "opacity")).toBe("settled");
    expect(leaveSettlement([{ property: "opacity", playState: "finished" }], "opacity")).toBe("settled");
    expect(leaveSettlement([{ property: "opacity", playState: "idle" }], "opacity")).toBe("settled");
    expect(leaveSettlement([{ property: "transform", playState: "running" }, { property: null, playState: "running" }], "opacity")).toBe("settled");
  });

  it("leaves the transitionend path in charge without Web Animations", () => {
    expect(leaveSettlement(null, "opacity")).toBe("wait");
  });
});

function counter() {
  const call = () => { call.count += 1; };
  call.count = 0;
  return call;
}

describe("settleLeave", () => {
  const element = (animations: unknown[] | undefined) => ({ getAnimations: animations && (() => animations) }) as unknown as Element;

  it("finishes at once for an absent element or one without a fade", () => {
    const done = counter();
    settleLeave(null, "opacity", done);
    settleLeave(element([]), "opacity", done);
    expect(done.count).toBe(2);
  });

  it("finishes when the live fade ends or is cancelled, unless disposed first", async () => {
    let end = () => {};
    let cancel = (_: unknown) => {};
    const ended = { transitionProperty: "opacity", playState: "running", finished: new Promise((resolve) => { end = () => resolve(undefined); }) };
    const cancelled = { transitionProperty: "opacity", playState: "running", finished: new Promise((_, reject) => { cancel = reject; }) };
    const onEnd = counter();
    const onCancel = counter();
    const onDisposed = counter();
    settleLeave(element([ended]), "opacity", onEnd);
    settleLeave(element([cancelled]), "opacity", onCancel);
    const dispose = settleLeave(element([{ ...ended, finished: ended.finished.then(() => undefined) }]), "opacity", onDisposed);
    expect(onEnd.count).toBe(0);
    dispose();
    end();
    cancel(new DOMException("cancelled", "AbortError"));
    await Promise.allSettled([ended.finished, cancelled.finished]);
    await Promise.resolve();
    await Promise.resolve();
    expect(onEnd.count).toBe(1);
    expect(onCancel.count).toBe(1);
    expect(onDisposed.count).toBe(0);
  });

  it("leaves the transitionend path in charge when the element has no getAnimations", () => {
    const done = counter();
    settleLeave(element(undefined), "opacity", done);
    expect(done.count).toBe(0);
  });
});
