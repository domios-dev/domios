import assert from "node:assert/strict";
import { test } from "node:test";
import { cameraStep, type CameraPolicyInput, type CameraPolicyState } from "./canvasCameraPolicy";
import { createCanvasStageMemory, type CanvasStageMemory } from "./canvasStageMemory";

const phone: CameraPolicyInput = { ready: true, followFit: true, fitOnResize: false, width: 390, height: 700, content: "a" };

function drive(state: CameraPolicyState, input: Partial<CameraPolicyInput>) {
  const step = cameraStep(state, { ...phone, ...input });
  state.revision = step.revision;
  if (step.fit) state.initialized = true;
  return step.fit;
}

test("a handheld camera fits on first show and new content only, and a moved camera never re-fits", () => {
  const state: CameraPolicyState = { initialized: false, moved: false, revision: "" };
  assert.equal(drive(state, { ready: false }), null);
  assert.equal(drive(state, {}), "initial");
  assert.equal(drive(state, {}), null, "re-render");
  assert.equal(drive(state, { height: 360 }), null, "keyboard or toolbar resize");
  assert.equal(drive(state, { content: "b" }), "follow");
  state.moved = true;
  assert.equal(drive(state, { content: "c", width: 700 }), null);
});

test("desktop still re-fits an untouched camera on resize", () => {
  const state: CameraPolicyState = { initialized: false, moved: false, revision: "" };
  drive(state, { fitOnResize: true });
  assert.equal(drive(state, { fitOnResize: true, height: 360 }), "follow");
});

test("a keyed camera survives a reload through storage, and only once persisted", () => {
  let raw: string | null = null;
  const storage = { getItem: () => raw, setItem: (_: string, value: string) => { raw = value; } };
  const open = () => createCanvasStageMemory("board:x", undefined, new Map<string, CanvasStageMemory>(), storage);
  const first = open();
  first.remember({ x: 4, y: 5, scale: 2 }, true, "a");
  assert.equal(raw, null, "paints do not write storage");
  first.persist();
  assert.deepEqual(open().read(), { transform: { x: 4, y: 5, scale: 2 }, userMoved: true, revision: "a" });
  for (let index = 0; index < 40; index++) {
    const memory = createCanvasStageMemory(`board:${index}`, undefined, new Map<string, CanvasStageMemory>(), storage);
    memory.remember({ x: index, y: 0, scale: 1 }, true);
    memory.persist();
  }
  assert.equal(JSON.parse(raw!).length, 24);
  raw = "broken";
  assert.equal(open().read()!.transform, null);
});
