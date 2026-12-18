import test from "node:test";
import assert from "node:assert/strict";
import {
  createTranscriptState,
  reduceTranscript,
  TRANSCRIPT_RETENTION_LIMIT,
  type NormalizedChatMessage,
  type TranscriptAuthority,
  type TranscriptState,
} from "@codeterm/chat-core";
import {
  attachmentActivity,
  hasHeldSnapshotBinding,
  rememberedKnownWindow,
  transcriptHoldsKnownTail,
  type KnownChatWindow,
} from "./chatSessionAuthority";
import { resolveInitialViewportHeight } from "./useMountedChatWindow";

const AUTHORITY: TranscriptAuthority = {
  sourceSessionId: "sess-1",
  sessionBindingNonce: "nonce-1",
};

function makeByteCursor(offset: number): string {
  return JSON.stringify({
    kind: "bytes",
    epoch: { source_session_id: "sess-1", session_binding_nonce: "nonce-1" },
    incarnation: "boot-1|t:abc|m:123",
    offset,
  });
}

function makeRows(count: number, prefix: string, startSeq = 0): NormalizedChatMessage[] {
  const baseMs = Date.parse("2026-04-01T10:00:00.000Z");
  return Array.from({ length: count }, (_, index) => ({
    id: `${prefix}-${startSeq + index}`,
    type: "assistant" as const,
    content: `row ${startSeq + index}`,
    timestamp: new Date(baseMs + (startSeq + index) * 1_000).toISOString(),
    seq: startSeq + index,
  }));
}

test("hasHeldSnapshotBinding matches only the exact windowKey and binding nonce", () => {
  assert.equal(hasHeldSnapshotBinding("tab-1:sess-1|nonce-a", "tab-1:sess-1", "nonce-a"), true);
  assert.equal(hasHeldSnapshotBinding("tab-1:sess-1|", "tab-1:sess-1", null), true);
  assert.equal(hasHeldSnapshotBinding("tab-1:sess-1|", "tab-1:sess-1", undefined), true);
  assert.equal(hasHeldSnapshotBinding("tab-1:sess-1|nonce-a", "tab-1:sess-1", "nonce-b"), false);
  assert.equal(hasHeldSnapshotBinding("tab-1:sess-1|nonce-a", "tab-2:sess-1", "nonce-a"), false);
  assert.equal(hasHeldSnapshotBinding(undefined, "tab-1:sess-1", "nonce-a"), false);
});

test("attachmentActivity stays ready (loading: false) while a held window revalidates in the background", () => {
  assert.deepEqual(attachmentActivity("attaching", false, true, true), { loading: false, recovering: false });
  assert.deepEqual(attachmentActivity("idle", false, true, true), { loading: false, recovering: false });
  assert.deepEqual(attachmentActivity("attaching", true, true, true), { loading: true, recovering: false });
  assert.deepEqual(attachmentActivity("attached", true, true, true), { loading: false, recovering: false });
});

test("rememberedKnownWindow preserves monotonic byte lengths only for matching authority and requires revision for items", () => {
  const prevBytes: KnownChatWindow = {
    source_session_id: "sess-1",
    session_binding_nonce: "nonce-1",
    end_offset: 128_000,
    file_length: 256_000,
    cursor: makeByteCursor(128_000),
  };
  const nextBytes = rememberedKnownWindow(
    {
      source_session_id: "sess-1",
      session_binding_nonce: "nonce-1",
      offset: 132_000,
      cursor: makeByteCursor(132_000),
    },
    prevBytes,
    "bytes",
  );
  assert.deepEqual(nextBytes, {
    source_session_id: "sess-1",
    session_binding_nonce: "nonce-1",
    end_offset: 132_000,
    file_length: 256_000,
    cursor: makeByteCursor(132_000),
  });

  // A rotated nonce or different session must never inherit previousWindow.file_length.
  const rotatedBytes = rememberedKnownWindow(
    {
      source_session_id: "sess-1",
      session_binding_nonce: "nonce-2",
      offset: 4_096,
      cursor: makeByteCursor(4_096),
    },
    prevBytes,
    "bytes",
  );
  assert.equal(rotatedBytes?.file_length, 4_096);

  const liveItemWithoutRevision = rememberedKnownWindow(
    {
      source_session_id: "sess-1",
      session_binding_nonce: "nonce-1",
      offset: 1_099_511_627_856,
      cursor: "{\"kind\":\"items\",\"epoch\":\"ep-1\",\"end\":1099511627856}",
    },
    undefined,
    "items",
  );
  assert.equal(liveItemWithoutRevision, null);

  const startItemWithRevision = rememberedKnownWindow(
    {
      source_session_id: "sess-1",
      session_binding_nonce: "nonce-1",
      offset: 1_099_511_627_856,
      file_length: 42,
      cursor: "{\"kind\":\"items\",\"epoch\":\"ep-1\"}",
    },
    undefined,
    "items",
  );
  assert.deepEqual(startItemWithRevision, {
    source_session_id: "sess-1",
    session_binding_nonce: "nonce-1",
    end_offset: 1_099_511_627_856,
    file_length: 42,
    cursor: "{\"kind\":\"items\",\"epoch\":\"ep-1\"}",
  });
});

test("transcriptHoldsKnownTail refuses detached, shed, shifted, or epoch-mismatched windows", () => {
  const knownBytes: KnownChatWindow = {
    source_session_id: "sess-1",
    session_binding_nonce: "nonce-1",
    end_offset: 2_000,
    file_length: 2_000,
    cursor: makeByteCursor(2_000),
  };

  let state = reduceTranscript(createTranscriptState(), {
    kind: "snapshot",
    authority: AUTHORITY,
    range: { unit: "bytes", start: 1_000, end: 2_000 },
    rows: makeRows(20, "snap", 0),
  }).state;
  assert.equal(transcriptHoldsKnownTail(state, knownBytes), true);

  // A shed hole at the tail must refuse knownWindow.
  const shedTail: TranscriptState = {
    ...state,
    segments: state.segments.map((segment) => ({ ...segment, shed: true })),
  };
  assert.equal(transcriptHoldsKnownTail(shedTail, knownBytes), false);

  // Retention evicting the sole ranged window sets detachedUnit -> must refuse knownWindow.
  const liveBurst = makeRows(TRANSCRIPT_RETENTION_LIMIT + 30, "live", 1_000);
  state = reduceTranscript(state, {
    kind: "delta",
    authority: AUTHORITY,
    range: null,
    rows: liveBurst,
  }).state;
  assert.equal(state.detachedUnit, "bytes");
  assert.equal(transcriptHoldsKnownTail(state, knownBytes), false);

  // Items window requires exact matching itemEpoch and non-shed tail segment.
  const itemsKnown: KnownChatWindow = {
    source_session_id: "sess-1",
    session_binding_nonce: "nonce-1",
    end_offset: 200,
    file_length: 7,
    cursor: JSON.stringify({ kind: "items", epoch: "ep-1" }),
  };
  const itemsState = reduceTranscript(createTranscriptState(), {
    kind: "snapshot",
    authority: AUTHORITY,
    range: { unit: "items", start: 120, end: 200 },
    itemCursor: { epoch: "ep-1" },
    rows: makeRows(80, "it", 0),
  }).state;
  assert.equal(transcriptHoldsKnownTail(itemsState, itemsKnown), true);
  assert.equal(
    transcriptHoldsKnownTail(itemsState, { ...itemsKnown, cursor: JSON.stringify({ kind: "items", epoch: "ep-2" }) }),
    false,
  );
  assert.equal(transcriptHoldsKnownTail(itemsState, { ...itemsKnown, end_offset: 199 }), false);
});

test("resolveInitialViewportHeight prefers measured scroller height and falls back to window.innerHeight", () => {
  const fakeEl = { clientHeight: 640 } as HTMLElement;
  assert.equal(resolveInitialViewportHeight(fakeEl), 640);
  const zeroEl = { clientHeight: 0 } as HTMLElement;
  const previousWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: { innerHeight: number } }).window = { innerHeight: 812 };
  try {
    assert.equal(resolveInitialViewportHeight(zeroEl), 812);
    assert.equal(resolveInitialViewportHeight(null), 812);
  } finally {
    if (previousWindow === undefined) delete (globalThis as { window?: unknown }).window;
    else (globalThis as { window?: unknown }).window = previousWindow;
  }
});
