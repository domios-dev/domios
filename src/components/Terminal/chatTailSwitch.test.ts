import test from "node:test";
import assert from "node:assert/strict";
import {
  attachmentActivity,
  hasHeldSnapshotBinding,
  rememberedKnownWindow,
  type KnownChatWindow,
} from "./chatSessionAuthority";
import { resolveInitialViewportHeight } from "./useMountedChatWindow";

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

test("rememberedKnownWindow preserves monotonic byte lengths and requires explicit revision for items cursors", () => {
  const prevBytes: KnownChatWindow = {
    source_session_id: "sess-1",
    session_binding_nonce: "nonce-1",
    end_offset: 128_000,
    file_length: 256_000,
    cursor: "{\"kind\":\"bytes\",\"offset\":128000}",
  };
  const nextBytes = rememberedKnownWindow(
    {
      source_session_id: "sess-1",
      session_binding_nonce: "nonce-1",
      offset: 132_000,
      cursor: "{\"kind\":\"bytes\",\"offset\":132000}",
    },
    prevBytes,
    "bytes",
  );
  assert.deepEqual(nextBytes, {
    source_session_id: "sess-1",
    session_binding_nonce: "nonce-1",
    end_offset: 132_000,
    file_length: 256_000,
    cursor: "{\"kind\":\"bytes\",\"offset\":132000}",
  });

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
