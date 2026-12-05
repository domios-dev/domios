// Run: node scripts/run-ts-unit-tests.mjs StreamControl.test.tsx
import "./surfaceDomGlobals.testdata";
import assert from "node:assert/strict";
import { act } from "react";
import { BROWSER_SURFACE_CHROME, BROWSER_SURFACE_TITLE } from "./browserChrome";
import { createFakeStreamTransport } from "./fakeStreamTransport.testdata";
import { StreamSurfaceView } from "./StreamSurfaceView";
import { SURFACE_METHOD } from "./surfaceStreamTransport";
import { flushAsync, getByRole, render, resizeStages, testSuite } from "./surfaceTestDom.testdata";

const suite = testSuite("StreamControl");
const state = { owner: "Jev", title: "Login", url: "https://a.test/", activity: "typing", profile: "clean", profiles: [] };
const decode = async () => ({ width: 800, height: 600, image: {} as CanvasImageSource, close: () => undefined });

async function mount() {
  const fake = createFakeStreamTransport();
  const view = await render(<StreamSurfaceView transport={fake.transport} chrome={BROWSER_SURFACE_CHROME} surfaceTitle={BROWSER_SURFACE_TITLE} initialState={state} decode={decode} />);
  await resizeStages(640, 480);
  return { ...view, fake };
}

async function take(fake: ReturnType<typeof createFakeStreamTransport>, host: HTMLElement) {
  await act(async () => fake.emitOpen());
  await flushAsync();
  await act(async () => getByRole(host, "img").dispatchEvent(new KeyboardEvent("keydown", { key: "a", code: "KeyA", bubbles: true })));
  await flushAsync();
  return fake.callsTo("input").slice(-1)[0]?.args;
}

suite.test("the preview shows agent activity and its takeover button claims control without page input", async () => {
  const { fake, host, unmount } = await mount();
  await act(async () => fake.emitOpen());
  await act(async () => fake.emitState({ ...state, actor: "Iris", activity: "reading the page" }));
  await act(async () => fake.emitState({ ...state, activity: "idle" }));
  assert.ok(host.querySelector('ol[aria-label="Recent browser activity"]')?.textContent?.includes("Iris · reading the page"));
  await act(async () => getByRole(host, "button", "Tap to take control").click());
  await flushAsync();
  const claim = fake.callsTo("control.take")[0]?.args;
  assert.equal(claim?.viewer, fake.viewer());
  assert.equal(claim?.takeover, true);
  assert.equal(claim?.stream, 1);
  assert.equal(fake.callsTo("input").length, 0);
  assert.ok(getByRole(host, "application"));
  await act(async () => fake.emitState({ ...state, viewportOwner: fake.viewer() }));
  await act(async () => getByRole(host, "button", "You're in control · Give back").click());
  await flushAsync();
  assert.equal(fake.callsTo("control.release")[0]?.args.lease, claim?.lease);
  assert.ok(getByRole(host, "button", "Tap to take control"));
  await unmount();
});

suite.test("input takes control, holder resizes, and give back releases the same lease", async () => {
  const { fake, host, unmount } = await mount();
  await act(async () => fake.emitState({ ...state, viewportOwner: "Desktop · other" }));
  assert.ok(getByRole(host, "status", "Desktop has control"));
  await resizeStages(390, 844);
  assert.equal(fake.callsTo(SURFACE_METHOD.resize).length, 0);
  const claim = await take(fake, host);
  assert.equal(claim?.viewer, fake.viewer());
  assert.equal(claim?.takeover, true);
  assert.equal(claim?.stream, 1);
  assert.equal(claim?.width, 390);
  await act(async () => fake.emitState({ ...state, viewportOwner: fake.viewer() }));
  await flushAsync();
  fake.clearCalls();
  await resizeStages(900, 650);
  await flushAsync();
  const resize = fake.callsTo(SURFACE_METHOD.resize).slice(-1)[0]?.args;
  assert.equal(resize?.viewer, fake.viewer());
  assert.equal(resize?.lease, claim?.lease);
  assert.equal(resize?.stream, 1);
  assert.equal(resize?.width, 900);
  await act(async () => getByRole(host, "button", "You're in control · Give back").click());
  await flushAsync();
  assert.equal(fake.callsTo("control.release").slice(-1)[0]?.args.lease, claim?.lease);
  fake.clearCalls();
  await resizeStages(500, 400);
  assert.equal(fake.callsTo(SURFACE_METHOD.resize).length, 0);
  await unmount();
});

suite.test("the takeover button on an older daemon waits for real input to claim the lease", async () => {
  const { fake, host, unmount } = await mount();
  fake.respond("control.take", () => { throw new Error('unknown view method "control.take"'); });
  await act(async () => fake.emitOpen());
  await act(async () => getByRole(host, "button", "Tap to take control").click());
  await flushAsync();
  assert.equal(fake.callsTo("input").length, 0);
  const canvas = getByRole(host, "application");
  await act(async () => canvas.dispatchEvent(new KeyboardEvent("keydown", { key: "a", code: "KeyA", bubbles: true })));
  await flushAsync();
  assert.equal(fake.callsTo("input")[0]?.args.takeover, true);
  await unmount();
});

suite.test("takeover elsewhere makes the displaced viewer read-only", async () => {
  const { fake, host, unmount } = await mount();
  await take(fake, host);
  await act(async () => fake.emitState({ ...state, viewportOwner: fake.viewer() }));
  await act(async () => fake.emitState({ ...state, viewportOwner: "Phone · other" }));
  assert.ok(getByRole(host, "img"));
  assert.ok(getByRole(host, "status", "Phone has control"));
  await unmount();
});

suite.test("a pointer held during displacement does not take control back", async () => {
  const { fake, host, unmount } = await mount();
  await take(fake, host);
  await act(async () => fake.emitState({ ...state, viewportOwner: fake.viewer() }));
  await act(async () => fake.emitFrame({ data: "", metadata: { deviceWidth: 800, deviceHeight: 600 } }));
  await flushAsync();
  const canvas = getByRole(host, "application");
  await act(async () => canvas.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 1, button: 0, clientX: 100, clientY: 100 })));
  await flushAsync();
  fake.clearCalls();
  await act(async () => fake.emitState({ ...state, viewportOwner: "Phone · other" }));
  await flushAsync();
  assert.ok(getByRole(host, "img"));
  assert.equal(fake.callsTo("input").length, 0);
  await unmount();
});

suite.test("a coalesced foreign state releases a pending takeover immediately", async () => {
  const { fake, host, unmount } = await mount();
  let finish: (() => void) | undefined;
  fake.respond("input", () => new Promise<void>((resolve) => { finish = resolve; }));
  await act(async () => fake.emitOpen());
  await flushAsync();
  await act(async () => getByRole(host, "img").dispatchEvent(new KeyboardEvent("keydown", { key: "a", code: "KeyA", bubbles: true })));
  await act(async () => fake.emitState({ ...state, viewportOwner: "Phone · other" }));
  assert.ok(getByRole(host, "img"));
  await flushAsync();
  assert.equal(fake.callsTo("control.release").length, 1);
  finish?.();
  await flushAsync();
  assert.equal(fake.callsTo("control.release").length, 1);
  await unmount();
});

suite.test("a displaced lease's late error does not cancel a newer takeover", async () => {
  const { fake, host, unmount } = await mount();
  let rejectOld: ((error: Error) => void) | undefined;
  let attempts = 0;
  fake.respond("input", () => ++attempts === 1 ? new Promise<void>((_, reject) => { rejectOld = reject; }) : undefined);
  await act(async () => fake.emitOpen());
  await flushAsync();
  await act(async () => getByRole(host, "img").dispatchEvent(new KeyboardEvent("keydown", { key: "a", code: "KeyA", bubbles: true })));
  await act(async () => fake.emitState({ ...state, viewportOwner: "Phone · other" }));
  await act(async () => getByRole(host, "img").dispatchEvent(new KeyboardEvent("keydown", { key: "b", code: "KeyB", bubbles: true })));
  rejectOld?.(new Error("control_lost"));
  await flushAsync();
  assert.equal(fake.callsTo("input").length, 2);
  assert.equal(fake.callsTo("input")[1]?.args.text, "b");
  assert.ok(getByRole(host, "application"));
  await unmount();
});

suite.test("a disconnected stream cannot submit a queued takeover", async () => {
  const { fake, host, unmount } = await mount();
  let finish: ((value: { generation: number }) => void) | undefined;
  fake.respond("viewer.info", () => new Promise((resolve) => { finish = resolve; }));
  await act(async () => fake.emitOpen());
  await act(async () => getByRole(host, "img").dispatchEvent(new KeyboardEvent("keydown", { key: "a", code: "KeyA", bubbles: true })));
  await act(async () => fake.emitClosed());
  fake.respond("viewer.info", () => ({ generation: 2 }));
  await act(async () => fake.emitOpen());
  finish?.({ generation: 1 });
  await flushAsync();
  assert.equal(fake.callsTo("input").length, 0);
  await unmount();
});

suite.test("a hidden document disconnects without reclaiming control", async () => {
  const { fake, host, unmount } = await mount();
  await take(fake, host);
  Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
  await act(async () => document.dispatchEvent(new Event("visibilitychange")));
  assert.equal(fake.disconnects(), 1);
  delete (document as unknown as Record<string, unknown>).visibilityState;
  await act(async () => document.dispatchEvent(new Event("visibilitychange")));
  assert.equal(fake.connections.length, 2);
  assert.ok(getByRole(host, "img"));
  await unmount();
});

void suite.run();
