import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveModelSwitchMarker } from "./modelSwitchModel";
import { isRenderableChatRow } from "./renderability";

test("model_switch system rows map to switched and kept inline markers", () => {
  assert.deepEqual(
    resolveModelSwitchMarker({
      type: "system",
      systemSubtype: "model_switch",
      toolInput: { action: "switched", model: "Opus 5.5" },
    }),
    {
      kind: "inline_marker",
      accessibleName: "Model → Opus 5.5",
      label: "Model → Opus 5.5",
      action: "switched",
      model: "Opus 5.5",
    },
  );
  assert.deepEqual(
    resolveModelSwitchMarker({
      type: "system",
      systemSubtype: "model_switch",
      toolInput: { action: "kept", model: "Sonnet 5.5" },
    }),
    {
      kind: "inline_marker",
      accessibleName: "Model kept: Sonnet 5.5",
      label: "Model kept: Sonnet 5.5",
      action: "kept",
      model: "Sonnet 5.5",
    },
  );
  assert.deepEqual(
    resolveModelSwitchMarker({
      type: "system",
      systemSubtype: "model_switch",
      toolInput: { action: "kept" },
    }),
    {
      kind: "inline_marker",
      accessibleName: "Model kept",
      label: "Model kept",
      action: "kept",
    },
  );
});

test("modelSwitchModel ignores non-model_switch rows and control characters in model names", () => {
  assert.equal(resolveModelSwitchMarker({ type: "user", systemSubtype: "model_switch" }), null);
  assert.equal(resolveModelSwitchMarker({ type: "local_command", systemSubtype: "model_switch" }), null);
  assert.equal(resolveModelSwitchMarker({ type: "system", systemSubtype: "turn_interrupted" }), null);
  assert.deepEqual(
    resolveModelSwitchMarker({
      type: "system",
      systemSubtype: "model_switch",
      toolInput: { action: "switched", model: "Opus\n5.5" },
    }),
    {
      kind: "inline_marker",
      accessibleName: "Model switched",
      label: "Model switched",
      action: "switched",
    },
  );
});

test("empty-content model_switch system rows remain renderable in the chat timeline", () => {
  assert.equal(
    isRenderableChatRow({
      id: "ms-1",
      type: "system",
      systemSubtype: "model_switch",
      content: "",
      toolInput: { action: "switched", model: "Opus 5.5" },
    }),
    true,
  );
});
