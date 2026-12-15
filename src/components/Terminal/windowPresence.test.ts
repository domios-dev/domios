import assert from "node:assert/strict";
import test from "node:test";
import { createWindowPresence, IDLE_MS, REPEAT_MS, tabInView, tabsCovered, windowInFront } from "./windowPresence";

const front = { visible: true, focused: true, focusInFrame: false, nativeFocused: null };

test("a window is in front only while it is visible and provably focused", () => {
  assert.equal(windowInFront(front), true);
  assert.equal(windowInFront({ ...front, visible: false }), false);
  assert.equal(windowInFront({ ...front, focused: false }), false);
  assert.equal(windowInFront({ ...front, nativeFocused: false }), false);
  // A browser never hears an embedded page lose focus; the desktop window does.
  assert.equal(windowInFront({ ...front, focusInFrame: true }), false);
  assert.equal(windowInFront({ ...front, focusInFrame: true, nativeFocused: true }), true);
});

test("no tab is in view under Settings or another view, however it is placed", () => {
  const tab = { inPortal: false, isActiveTab: true, hasDockSlot: true, workspaceViewActive: true, workspaceCanvasVisible: false, covered: false };
  for (const mode of ["full", "floating", "docked"] as const) {
    assert.equal(tabInView({ ...tab, mode }), true, mode);
    assert.equal(tabInView({ ...tab, mode, workspaceViewActive: false }), false, mode);
    assert.equal(tabInView({ ...tab, mode, covered: true }), false, mode);
  }
  assert.equal(tabInView({ ...tab, mode: "docked", hasDockSlot: false }), false);
  assert.equal(tabInView({ ...tab, mode: "full", isActiveTab: false }), false);
  assert.equal(tabInView({ ...tab, mode: "full", workspaceCanvasVisible: true }), false);
  assert.equal(tabInView({ ...tab, mode: "full", inPortal: true, workspaceViewActive: false }), true);
});

function harness() {
  const sent: string[] = [];
  const state = { now: 0, inFront: true, unreachable: "" };
  let timers: { at: number; run: () => void }[] = [];
  const sequences: number[] = [];
  let inFrontCalls = 0;
  const presence = createWindowPresence({
    now: () => state.now,
    after: (ms, run) => {
      const timer = { at: state.now + ms, run };
      timers.push(timer);
      return () => { timers = timers.filter((item) => item !== timer); };
    },
    inFront: () => { inFrontCalls += 1; return state.inFront; },
    send: async (peerId, sequence, tabs) => {
      sequences.push(sequence);
      sent.push(`${peerId ?? "here"}:${tabs.join("+")}`);
      if (peerId === state.unreachable) throw new Error("unreachable");
    },
  });
  const advance = (ms: number) => {
    const end = state.now + ms;
    for (;;) {
      const next = timers.filter((timer) => timer.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      state.now = next.at;
      timers = timers.filter((timer) => timer !== next);
      next.run();
    }
    state.now = end;
  };
  return {
    presence,
    state,
    sequences,
    advance,
    sent: () => sent.splice(0),
    inFrontCalls: () => { const n = inFrontCalls; inFrontCalls = 0; return n; },
  };
}
const settled = () => Promise.resolve();

test("one message per machine names the tabs shown there and repeats while nothing changes", async () => {
  const { presence, sequences, advance, sent } = harness();
  presence.show("a");
  presence.show("mesh:p/r1");
  const hide = presence.show("b");
  await settled();
  assert.deepEqual(sent(), ["here:a+b", "p:r1"]);
  advance(REPEAT_MS);
  assert.deepEqual(sent(), ["here:a+b", "p:r1"]);
  hide();
  await settled();
  assert.deepEqual(sent(), ["here:a"]);
  assert.deepEqual(sequences, [...sequences].sort((x, y) => x - y));
});

test("a tab that moves within the window is never reported as left", async () => {
  const { presence, sent } = harness();
  const hide = presence.show("a");
  await settled();
  sent();
  hide();
  presence.show("a");
  await settled();
  assert.deepEqual(sent(), []);
});

test("the person is gone after a minute without input and back with the next key", async () => {
  const { presence, advance, sent } = harness();
  presence.show("a");
  await settled();
  advance(IDLE_MS - 1);
  assert.ok(sent().every((report) => report === "here:a"));
  advance(1);
  assert.deepEqual(sent(), ["here:"]);
  advance(IDLE_MS * 10);
  assert.deepEqual(sent(), [], "an unused window stays quiet");
  presence.input();
  assert.deepEqual(sent(), ["here:a"]);
  advance(IDLE_MS - 1);
  presence.input();
  sent();
  advance(IDLE_MS - 1);
  assert.ok(sent().every((report) => report === "here:a"), "input keeps the window in use");
});

test("a closing page says goodbye and speaks again when the browser brings it back", async () => {
  const { presence, sent } = harness();
  presence.show("a");
  await settled();
  sent();
  presence.pageClosed(true);
  presence.input();
  assert.deepEqual(sent(), ["here:"]);
  presence.pageClosed(false);
  assert.deepEqual(sent(), ["here:a"]);
});

test("the next key shows the tab again after a dialog closed without a focus change", async () => {
  const { presence, state, sent } = harness();
  presence.show("a");
  await settled();
  state.inFront = false;
  presence.windowChanged();
  sent();
  state.inFront = true;
  presence.input();
  assert.deepEqual(sent(), ["here:a"]);
});

test("a machine that does not answer is asked ever less often, the others as before", async () => {
  const { presence, state, advance, sent } = harness();
  state.unreachable = "p";
  presence.show("a");
  presence.show("mesh:p/r1");
  await settled();
  const reports: string[] = [];
  const repeat = async (times: number) => {
    for (let index = 0; index < times; index += 1) {
      presence.input();
      advance(REPEAT_MS);
      await new Promise((resolve) => setImmediate(resolve));
      reports.push(...sent());
    }
    const counted = (who: string) => reports.filter((report) => report === who).length;
    const result = { here: counted("here:a"), peer: counted("p:r1") };
    reports.length = 0;
    return result;
  };
  const silent = await repeat(60);
  assert.equal(silent.here, 61);
  assert.ok(silent.peer >= 3 && silent.peer <= 8, `${silent.peer} tries in ten minutes`);
  state.unreachable = "";
  presence.reconnected();
  const back = await repeat(6);
  assert.equal(back.peer, 7, "back to every ten seconds at once");
});

test("a dialog on screen covers the tabs, Settings with its own tab does not", () => {
  const root = (rects: number) => ({
    querySelectorAll: (selector: string) => {
      assert.match(selector, /aria-modal/);
      return [{ getClientRects: () => ({ length: rects }) }];
    },
  }) as unknown as ParentNode;
  assert.equal(tabsCovered(root(1)), true);
  assert.equal(tabsCovered(root(0)), false, "a closed one that stays mounted");
});

test("leaving the window is reported at once", async () => {
  const { presence, state, sent } = harness();
  presence.show("a");
  await settled();
  sent();
  state.inFront = false;
  presence.windowChanged();
  presence.windowChanged();
  assert.deepEqual(sent(), ["here:"]);
  state.inFront = true;
  presence.windowChanged();
  presence.reconnected();
  assert.deepEqual(sent(), ["here:a", "here:a"]);
});

test("inputs while no tab is shown or while covered do not re-query inFront", async () => {
  const { presence, state, advance, sent, inFrontCalls } = harness();
  // No tab shown (e.g. phone sidebar covering main view): inputs must not probe inFront.
  inFrontCalls();
  for (let i = 0; i < 50; i += 1) presence.input();
  assert.equal(inFrontCalls(), 0, "no tab shown must not probe inFront on input");

  // Show a tab, then cover it with a modal (inFront = false).
  const hide = presence.show("a");
  await settled();
  sent();
  state.inFront = false;
  presence.windowChanged();
  sent();
  inFrontCalls();

  // Pointer moves while covered must never probe inFront.
  for (let i = 0; i < 50; i += 1) presence.input(false);
  assert.equal(inFrontCalls(), 0, "pointermove while covered must not probe inFront");

  // Uncovering publishes at once on windowChanged.
  state.inFront = true;
  presence.windowChanged();
  assert.deepEqual(sent(), ["here:a"]);

  // Going idle clears presence; the very first pointermove after idle publishes at once and resumes the 10 s beat.
  advance(IDLE_MS);
  assert.deepEqual(sent().slice(-1), ["here:"]);
  inFrontCalls();
  presence.input(false);
  assert.deepEqual(sent(), ["here:a"]);
  assert.equal(inFrontCalls(), 1);
  for (let i = 0; i < 50; i += 1) presence.input(false);
  assert.equal(inFrontCalls(), 0, "pointermove while active must not probe inFront");
  advance(REPEAT_MS);
  assert.deepEqual(sent(), ["here:a"]);

  hide();
  await settled();
});
