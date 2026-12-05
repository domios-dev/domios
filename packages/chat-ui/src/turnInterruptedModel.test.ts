import assert from "node:assert/strict";
import { test } from "node:test";
import { isRenderableChatRow } from "./renderability";
import { resolveTurnInterruptedMarker } from "./turnInterruptedModel";

test("turn_interrupted system subtype maps to an inline marker, with optional reason", () => {
  assert.deepEqual(
    resolveTurnInterruptedMarker({ type: "system", systemSubtype: "turn_interrupted" }),
    { kind: "inline_marker", accessibleName: "Turn interrupted", label: "Interrupted" },
  );
  assert.deepEqual(
    resolveTurnInterruptedMarker({
      type: "system",
      systemSubtype: "turn_interrupted",
      toolInput: { reason: "tool use" },
    }),
    {
      kind: "inline_marker",
      accessibleName: "Turn interrupted",
      label: "Interrupted · tool use",
      reason: "tool use",
    },
  );
});

test("a provider's own aborted-turn record is the same marker and never shows its raw text", () => {
  assert.deepEqual(
    resolveTurnInterruptedMarker({ type: "system", systemSubtype: "turn_aborted" }),
    { kind: "inline_marker", accessibleName: "Turn interrupted", label: "Interrupted" },
  );
});

test("malformed or control-character reasons fall back cleanly to the bare marker", () => {
  assert.deepEqual(
    resolveTurnInterruptedMarker({
      type: "system",
      systemSubtype: "turn_interrupted",
      toolInput: { reason: "bad\nreason" },
    }),
    { kind: "inline_marker", accessibleName: "Turn interrupted", label: "Interrupted" },
  );
  assert.deepEqual(
    resolveTurnInterruptedMarker({
      type: "system",
      systemSubtype: "turn_interrupted",
      toolInput: { reason: "   " },
    }),
    { kind: "inline_marker", accessibleName: "Turn interrupted", label: "Interrupted" },
  );
});

test("core render model never classifies user bubbles or unrelated subtypes as interruption markers", () => {
  assert.equal(resolveTurnInterruptedMarker({ type: "user", systemSubtype: "turn_interrupted" }), null);
  assert.equal(resolveTurnInterruptedMarker({ type: "user" }), null);
  assert.equal(resolveTurnInterruptedMarker({ type: "system", systemSubtype: "api_error" }), null);
  assert.equal(resolveTurnInterruptedMarker({ type: "assistant" }), null);
});

test("empty-content turn_interrupted system rows remain renderable in the chat timeline", () => {
  assert.equal(
    isRenderableChatRow({ id: "int-1", type: "system", systemSubtype: "turn_interrupted", content: "" }),
    true,
  );
});
