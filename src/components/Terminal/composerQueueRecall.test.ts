import { describe, expect, it } from "vitest";
import { formatAttachmentMarker } from "@codeterm/chat-core";
import { frontendSignals } from "../../lib/frontendUpdate/appState";
import { DraftPersistence } from "../../lib/frontendUpdate/draftPersistence";
import type { DeliverySend } from "./chatDeliveryModel";
import type { ChatSendStatus } from "./chatSendStatus";
import { absorbContentCapsules, adoptRestoredCapsules, capsuleToken, decodeCapsuleRegistry, EMPTY_CAPSULES, type CapsuleRegistry } from "./composerCapsules";
import type { QueuedSendItem } from "./composerQueueModel";
import { decodeComposerReply } from "./composerReply";
import {
  canTriggerQueuedTakeBack,
  combineDisplacedReply,
  decideQueuedTakeBack,
  joinPrependedDraft,
  reconstructRestoredDraft,
  restoreDraftIntoPersistence,
  settleUncertainTakeBack,
  type TrackedQueuedDraft,
} from "./composerQueueRecall";

function makeStatus(overrides: Partial<ChatSendStatus> & { send_id: string; state: ChatSendStatus["state"]; sequence: number }): ChatSendStatus {
  return {
    tab_id: "tab-1",
    ledger_id: "ledger-1",
    retained_from: 1,
    error: null,
    ...overrides,
  };
}

function makeSend(id: string, content: string, sentAtMs: number, overrides: Partial<DeliverySend> = {}): DeliverySend {
  return {
    id,
    correlationId: id,
    content,
    sentAtMs,
    ...overrides,
  };
}

function makeQueueItem(sendId: string, correlationId: string, version = 0, preview = "preview"): QueuedSendItem {
  return { sendId, correlationId, version, preview };
}

describe("canTriggerQueuedTakeBack", () => {
  const ready = {
    composerActive: true,
    queueEditable: true,
    composerEmpty: true,
    pickerOpen: false,
    mentionPickerOpen: false,
    composing: false,
    hasModifier: false,
    repeat: false,
    remoteOffline: false,
  };

  it("allows only unmodified non-repeat ArrowUp in an empty active editable composer", () => {
    expect(canTriggerQueuedTakeBack(ready)).toBe(true);
    expect(canTriggerQueuedTakeBack({ ...ready, composerEmpty: false })).toBe(false);
    expect(canTriggerQueuedTakeBack({ ...ready, queueEditable: false })).toBe(false);
    expect(canTriggerQueuedTakeBack({ ...ready, composerActive: false })).toBe(false);
    expect(canTriggerQueuedTakeBack({ ...ready, pickerOpen: true })).toBe(false);
    expect(canTriggerQueuedTakeBack({ ...ready, mentionPickerOpen: true })).toBe(false);
    expect(canTriggerQueuedTakeBack({ ...ready, composing: true })).toBe(false);
    expect(canTriggerQueuedTakeBack({ ...ready, hasModifier: true })).toBe(false);
    expect(canTriggerQueuedTakeBack({ ...ready, repeat: true })).toBe(false);
    expect(canTriggerQueuedTakeBack({ ...ready, remoteOffline: true })).toBe(false);
  });
});

describe("decideQueuedTakeBack", () => {
  it("returns none when there are no messages or the composer is non-empty or queue is not editable", () => {
    expect(decideQueuedTakeBack({ queueItems: [], sends: [], queueEditable: true, composerEmpty: true })).toEqual({ kind: "none" });
    const status = makeStatus({ send_id: "s1", correlationId: "c1", state: "held", sequence: 1 });
    const send = makeSend("c1", "first", 100, { status });
    const item = makeQueueItem("s1", "c1", 0, "first");
    expect(decideQueuedTakeBack({ queueItems: [item], sends: [send], hostStatuses: [status], queueEditable: true, composerEmpty: false })).toEqual({ kind: "none" });
    expect(decideQueuedTakeBack({ queueItems: [item], sends: [send], hostStatuses: [status], queueEditable: false, composerEmpty: true })).toEqual({ kind: "none" });
  });

  it("selects the newest queued message when it is waiting in the editable queue", () => {
    const s1 = makeStatus({ send_id: "s1", correlationId: "c1", state: "held", sequence: 1 });
    const s2 = makeStatus({ send_id: "s2", correlationId: "c2", state: "held", sequence: 2 });
    const send1 = makeSend("c1", "older", 100, { status: s1 });
    const send2 = makeSend("c2", "newest", 200, { status: s2 });
    const item1 = makeQueueItem("s1", "c1", 0, "older");
    const item2 = makeQueueItem("s2", "c2", 1, "newest");

    expect(decideQueuedTakeBack({
      queueItems: [item1, item2],
      sends: [send1, send2],
      hostStatuses: [s1, s2],
      queueEditable: true,
      composerEmpty: true,
    })).toEqual({ kind: "cancel", item: item2, send: send2 });
  });

  it("returns none when the newest message has already gone to the agent", () => {
    for (const state of ["written", "delivered", "submit_unconfirmed"] as const) {
      const status = makeStatus({ send_id: "s1", correlationId: "c1", state, sequence: 1 });
      const send = makeSend("c1", "sent", 100, { status });
      expect(decideQueuedTakeBack({
        queueItems: [],
        sends: [send],
        hostStatuses: [status],
        queueEditable: true,
        composerEmpty: true,
      })).toEqual({ kind: "none" });
    }
  });

  it("returns none when the newest message has gone even if an older one still waits in the queue", () => {
    const olderStatus = makeStatus({ send_id: "s1", correlationId: "c1", state: "held", sequence: 1 });
    const newerStatus = makeStatus({ send_id: "s2", correlationId: "c2", state: "written", sequence: 2 });
    const olderSend = makeSend("c1", "older", 100, { status: olderStatus });
    const newerSend = makeSend("c2", "newer", 200, { status: newerStatus });
    const olderItem = makeQueueItem("s1", "c1", 0, "older");

    expect(decideQueuedTakeBack({
      queueItems: [olderItem],
      sends: [olderSend, newerSend],
      hostStatuses: [olderStatus, newerStatus],
      queueEditable: true,
      composerEmpty: true,
    })).toEqual({ kind: "none" });

    // Also when a newer local send is still in-flight before host status arrives.
    const inFlightSend = makeSend("c3", "in flight", 300);
    expect(decideQueuedTakeBack({
      queueItems: [olderItem],
      sends: [olderSend, inFlightSend],
      hostStatuses: [olderStatus],
      queueEditable: true,
      composerEmpty: true,
    })).toEqual({ kind: "none" });
  });

  it("never takes back a foreign message sent from another device or an older local message behind it", () => {
    const foreignStatus = makeStatus({ send_id: "foreign-1", correlationId: "foreign-c1", state: "held", sequence: 1 });
    const foreignItem = makeQueueItem("foreign-1", "foreign-c1", 0, "from phone");
    expect(decideQueuedTakeBack({
      queueItems: [foreignItem],
      sends: [],
      hostStatuses: [foreignStatus],
      queueEditable: true,
      composerEmpty: true,
    })).toEqual({ kind: "none" });

    const localStatus = makeStatus({ send_id: "local-1", correlationId: "local-c1", state: "held", sequence: 1 });
    const localSend = makeSend("local-c1", "from desktop", 100, { status: localStatus });
    const localItem = makeQueueItem("local-1", "local-c1", 0, "from desktop");
    const newerForeignItem = makeQueueItem("foreign-2", "foreign-c2", 0, "from phone");
    const newerForeignHeld = makeStatus({ send_id: "foreign-2", correlationId: "foreign-c2", state: "held", sequence: 2 });

    expect(decideQueuedTakeBack({
      queueItems: [localItem, newerForeignItem],
      sends: [localSend],
      hostStatuses: [localStatus, newerForeignHeld],
      queueEditable: true,
      composerEmpty: true,
    })).toEqual({ kind: "none" });

    const newerForeignDelivered = makeStatus({ send_id: "foreign-2", correlationId: "foreign-c2", state: "delivered", sequence: 2 });
    expect(decideQueuedTakeBack({
      queueItems: [localItem],
      sends: [localSend],
      hostStatuses: [localStatus, newerForeignDelivered],
      queueEditable: true,
      composerEmpty: true,
    })).toEqual({ kind: "none" });
  });

  it("ignores system sends and claimed items, and requests a one-shot queue refresh when held status predates queue read", () => {
    const localStatus = makeStatus({ send_id: "s1", correlationId: "c1", state: "held", sequence: 1 });
    const systemStatus = makeStatus({
      send_id: "sys-1", correlationId: "sys-c1", state: "delivered", sequence: 2,
      system_send: { content: "heartbeat", sent_at_ms: 200 },
    });
    const localSend = makeSend("c1", "my queued message", 100, { status: localStatus });
    const systemSend = makeSend("sys-1", "heartbeat", 200, { status: systemStatus });
    const localItem = makeQueueItem("s1", "c1", 0, "my queued message");

    expect(decideQueuedTakeBack({
      queueItems: [localItem],
      sends: [localSend, systemSend],
      hostStatuses: [localStatus, systemStatus],
      queueEditable: true,
      composerEmpty: true,
    })).toEqual({ kind: "cancel", item: localItem, send: localSend });

    expect(decideQueuedTakeBack({
      queueItems: [localItem],
      claimedSendIds: ["s1"],
      sends: [localSend],
      hostStatuses: [localStatus],
      queueEditable: true,
      composerEmpty: true,
    })).toEqual({ kind: "none" });

    expect(decideQueuedTakeBack({
      queueItems: [],
      sends: [localSend],
      hostStatuses: [localStatus],
      queueEditable: true,
      composerEmpty: true,
    })).toEqual({ kind: "refresh_queue", send: localSend });

    expect(decideQueuedTakeBack({
      queueItems: [],
      sends: [localSend],
      hostStatuses: [localStatus],
      queueEditable: true,
      composerEmpty: true,
      queueFresh: true,
    })).toEqual({ kind: "none" });
  });

  it("orders local sends by when the person pressed send, not by late host admission sequence", () => {
    // Slow-upload A was sent first (sentAtMs 100) but admitted second (sequence 2, held);
    // plain B was sent second (sentAtMs 200) and reached the agent first (sequence 1, delivered).
    const slowAStatus = makeStatus({ send_id: "s-a", correlationId: "c-a", state: "held", sequence: 2 });
    const fastBStatus = makeStatus({ send_id: "s-b", correlationId: "c-b", state: "delivered", sequence: 1 });
    const sendA = makeSend("c-a", "slow upload", 100, { status: slowAStatus });
    const sendB = makeSend("c-b", "plain follow-up", 200, { status: fastBStatus });
    const itemA = makeQueueItem("s-a", "c-a", 0, "slow upload");

    expect(decideQueuedTakeBack({
      queueItems: [itemA],
      sends: [sendA, sendB],
      hostStatuses: [fastBStatus, slowAStatus],
      queueEditable: true,
      composerEmpty: true,
    })).toEqual({ kind: "none" });

    // If both are still queued with A admitted after B, Up takes back B (the person's last send), not A.
    const fastBHeld = makeStatus({ send_id: "s-b", correlationId: "c-b", state: "held", sequence: 1 });
    const itemB = makeQueueItem("s-b", "c-b", 0, "plain follow-up");
    expect(decideQueuedTakeBack({
      queueItems: [itemB, itemA],
      sends: [sendA, makeSend("c-b", "plain follow-up", 200, { status: fastBHeld })],
      hostStatuses: [fastBHeld, slowAStatus],
      queueEditable: true,
      composerEmpty: true,
    })).toEqual({
      kind: "cancel",
      item: itemB,
      send: makeSend("c-b", "plain follow-up", 200, { status: fastBHeld }),
    });
  });

  it("aborts after refresh when expectedTarget no longer matches the newest send", () => {
    const statusA = makeStatus({ send_id: "s-a", correlationId: "c-a", state: "held", sequence: 1 });
    const statusB = makeStatus({ send_id: "s-b", correlationId: "c-b", state: "held", sequence: 2 });
    const sendA = makeSend("c-a", "first", 100, { status: statusA });
    const sendB = makeSend("c-b", "second", 200, { status: statusB });
    const itemA = makeQueueItem("s-a", "c-a", 0, "first");
    const itemB = makeQueueItem("s-b", "c-b", 0, "second");

    expect(decideQueuedTakeBack({
      queueItems: [itemA, itemB],
      sends: [sendA, sendB],
      hostStatuses: [statusA, statusB],
      queueEditable: true,
      composerEmpty: true,
      queueFresh: true,
      expectedTarget: { id: sendA.id, correlationId: sendA.correlationId, sendId: statusA.send_id },
    })).toEqual({ kind: "none" });
  });
});

describe("draft restoration helpers", () => {
  it("prepends returned text ahead of text typed while cancel was in flight", () => {
    expect(joinPrependedDraft("original", "")).toBe("original");
    expect(joinPrependedDraft("", "typed")).toBe("typed");
    expect(joinPrependedDraft("original", "typed")).toBe("original\ntyped");
    expect(joinPrependedDraft("original ", "typed")).toBe("original typed");
    expect(joinPrependedDraft("original", " typed")).toBe("original typed");
  });

  it("restores tracked draft with queue appends and falls back to sent content with reply quote", () => {
    const tracked: TrackedQueuedDraft = {
      text: "initial",
      capsules: EMPTY_CAPSULES,
      attachments: ["/tmp/a.png"],
      voice: [],
      reply: { label: "Agent", excerpt: "snippet", ref: "m1", path: "/tmp/q.md" },
    };
    const withAppend = makeSend("c1", "initial\n\nadded", 100, {
      queueEdit: { version: 1, appended: "\n\nadded" },
    });
    expect(reconstructRestoredDraft(withAppend, tracked)).toEqual({
      text: "initial\n\nadded",
      capsules: EMPTY_CAPSULES,
      attachments: ["/tmp/a.png"],
      voice: [],
      reply: tracked.reply,
      fromSentContent: false,
    });

    const quote = formatAttachmentMarker("/tmp/q.md", "quote", "Agent", { ref: "m1", excerpt: "snippet" });
    const reloaded = makeSend("c2", `${quote}\ncheck <domios type="tab" id="t1" />`, 100);
    expect(reconstructRestoredDraft(reloaded)).toEqual({
      text: 'check <domios type="tab" id="t1" />',
      capsules: EMPTY_CAPSULES,
      attachments: [],
      voice: [],
      reply: { label: "Agent", excerpt: "snippet", ref: "m1", path: "/tmp/q.md" },
      fromSentContent: true,
    });
  });

  it("preserves raw file @mentions while restoring capsules and remaps colliding capsule labels", () => {
    const img1 = { label: "image1", kind: "image" as const, path: "/tmp/first.png" };
    const img2 = { label: "image1", kind: "image" as const, path: "/tmp/second.png" };
    const source: CapsuleRegistry = { image1: img1 };
    const current: CapsuleRegistry = { image1: img2 };
    const fileMention = formatAttachmentMarker("/repo/README.md");
    const restored = adoptRestoredCapsules(`see ${capsuleToken("image1")} and ${fileMention}`, source, current);
    expect(restored.text).toContain(fileMention);
    expect(restored.text).toContain(capsuleToken("image2"));
    expect(restored.registry.image1.path).toBe("/tmp/second.png");
    expect(restored.registry.image2.path).toBe("/tmp/first.png");

    const fromContent = absorbContentCapsules(
      `inspect ${formatAttachmentMarker("/tmp/shot.png", "image", "image1")} and ${fileMention}`,
      EMPTY_CAPSULES,
    );
    expect(fromContent.text).toContain(fileMention);
    expect(fromContent.text).toContain(capsuleToken("image1"));
    expect(fromContent.registry.image1.path).toBe("/tmp/shot.png");
  });

  it("writes restored text, capsules, docked attachments, and reply into the originating tab draft ahead of existing text", () => {
    frontendSignals.hydrate({ activeWorkspaceId: null, activeTabId: null, drafts: {}, scroll: {} });
    const persistence = new DraftPersistence({ read: async () => new Map(), write: async () => {} });
    persistence.edit("tab-session-chat:tab-a", "already in draft");
    restoreDraftIntoPersistence(persistence, "tab-a", {
      text: `look ${capsuleToken("image1")}`,
      capsules: { image1: { label: "image1", kind: "image", path: "/tmp/inline.png" } },
      attachments: ["/tmp/docked.png"],
      voice: [],
      reply: { label: "Agent", excerpt: "quoted", ref: "m1", path: "/tmp/q.md" },
      fromSentContent: false,
    });

    const savedText = persistence.records.get("tab-session-chat:tab-a") ?? "";
    expect(savedText).toContain(`look ${capsuleToken("image1")}`);
    expect(savedText.endsWith("\nalready in draft")).toBe(true);
    const savedCapsules = decodeCapsuleRegistry(persistence.records.get("tab-session-chat-capsules:tab-a") ?? "");
    expect(Object.values(savedCapsules).map((capsule) => capsule.path).sort()).toEqual(["/tmp/docked.png", "/tmp/inline.png"]);
    expect(decodeComposerReply(persistence.records.get("tab-session-chat-reply:tab-a") ?? "")).toEqual({
      label: "Agent",
      excerpt: "quoted",
      ref: "m1",
      path: "/tmp/q.md",
    });
  });

  it("keeps both reply quotes when a newer quote Q2 was chosen while Q1 was returning", () => {
    const q1 = { label: "First", excerpt: "old quote", ref: "m1", path: "/tmp/q1.md" };
    const q2 = { label: "Second", excerpt: "new quote", ref: "m2", path: "/tmp/q2.md" };
    const filePlan = combineDisplacedReply("my message", q1, q2);
    expect(filePlan.reply).toEqual(q2);
    expect(filePlan.text).toBe("my message");
    expect(filePlan.displacedQuoteMarker).toBe(formatAttachmentMarker("/tmp/q1.md", "quote", "First", { ref: "m1", excerpt: "old quote" }));

    const inlineQ1 = { label: "First", excerpt: "old quote", ref: "m1", path: "", content: "First:\n> old quote" };
    const inlinePlan = combineDisplacedReply("my message", inlineQ1, q2);
    expect(inlinePlan.reply).toEqual(q2);
    expect(inlinePlan.displacedQuoteMarker).toBeNull();
    expect(inlinePlan.text).toBe("First:\n> old quote\n\nmy message");

    // Persistence restore also preserves both Q2 in the reply slot and Q1 as a quote capsule ahead of A's text.
    frontendSignals.hydrate({ activeWorkspaceId: null, activeTabId: null, drafts: {}, scroll: {} });
    const persistence = new DraftPersistence({ read: async () => new Map(), write: async () => {} });
    persistence.edit("tab-session-chat-reply:tab-q", JSON.stringify(q2));
    restoreDraftIntoPersistence(persistence, "tab-q", {
      text: "body of A",
      capsules: EMPTY_CAPSULES,
      attachments: [],
      voice: [],
      reply: q1,
      fromSentContent: false,
    });
    expect(decodeComposerReply(persistence.records.get("tab-session-chat-reply:tab-q") ?? "")).toEqual(q2);
    const savedCapsules = decodeCapsuleRegistry(persistence.records.get("tab-session-chat-capsules:tab-q") ?? "");
    expect(Object.values(savedCapsules).map((capsule) => [capsule.kind, capsule.path])).toEqual([["quote", "/tmp/q1.md"]]);
    expect(persistence.records.get("tab-session-chat:tab-q")).toContain("body of A");
  });

  it("settles an uncertain take-back only on authoritative host proof and ignores stale negative reads", () => {
    const pending = { sendId: "s1", correlationId: "c1", cancelReadSeq: 5 };
    const cancelled = makeStatus({ send_id: "s1", correlationId: "c1", state: "failed", error: "user_cancelled_queued_send", sequence: 1 });
    const held = makeStatus({ send_id: "s1", correlationId: "c1", state: "held", sequence: 1 });
    const written = makeStatus({ send_id: "s1", correlationId: "c1", state: "written", sequence: 1 });
    const unconfirmed = makeStatus({ send_id: "s1", correlationId: "c1", state: "submit_unconfirmed", sequence: 1 });
    const delivered = makeStatus({ send_id: "s1", correlationId: "c1", state: "delivered", sequence: 1 });
    const otherFailed = makeStatus({ send_id: "s1", correlationId: "c1", state: "failed", error: "launch_ended_before_write", sequence: 1 });
    const unrelated = makeStatus({ send_id: "s2", correlationId: "c2", state: "failed", error: "user_cancelled_queued_send", sequence: 2 });

    // Live events without a read number count only for positive proof or terminal state (delivered, failed).
    expect(settleUncertainTakeBack(pending, { kind: "status", status: cancelled })).toBe("restore");
    expect(settleUncertainTakeBack(pending, { kind: "status", status: held })).toBe("keep");
    expect(settleUncertainTakeBack(pending, { kind: "status", status: written })).toBe("keep");
    expect(settleUncertainTakeBack(pending, { kind: "status", status: unconfirmed })).toBe("keep");
    expect(settleUncertainTakeBack(pending, { kind: "status", status: delivered })).toBe("drop");
    expect(settleUncertainTakeBack(pending, { kind: "status", status: otherFailed })).toBe("drop");
    expect(settleUncertainTakeBack(pending, { kind: "status", status: unrelated })).toBe("keep");

    // Reads started before or at cancelReadSeq ignore negative evidence but still honor positive proof.
    expect(settleUncertainTakeBack(pending, { kind: "reconcile_statuses", statuses: [cancelled], readSeq: 4 })).toBe("restore");
    expect(settleUncertainTakeBack(pending, { kind: "reconcile_statuses", statuses: [held], readSeq: 5 })).toBe("keep");
    expect(settleUncertainTakeBack(pending, { kind: "reconcile_statuses", statuses: [delivered], readSeq: 5 })).toBe("keep");
    expect(settleUncertainTakeBack(pending, { kind: "reconcile_statuses", statuses: [unrelated], readSeq: 4 })).toBe("keep");

    // Reads started after cancelReadSeq settle both positive and negative outcomes.
    expect(settleUncertainTakeBack(pending, { kind: "reconcile_statuses", statuses: [cancelled], readSeq: 6 })).toBe("restore");
    expect(settleUncertainTakeBack(pending, { kind: "reconcile_statuses", statuses: [held], readSeq: 6 })).toBe("drop");
    expect(settleUncertainTakeBack(pending, { kind: "reconcile_statuses", statuses: [written], readSeq: 6 })).toBe("drop");
    expect(settleUncertainTakeBack(pending, { kind: "reconcile_statuses", statuses: [otherFailed], readSeq: 6 })).toBe("drop");
    expect(settleUncertainTakeBack(pending, { kind: "reconcile_statuses", statuses: [unrelated], readSeq: 6 })).toBe("drop");

    // Stale queue reads are ignored; fresh queue reads drop if still queued or claimed.
    expect(settleUncertainTakeBack(pending, { kind: "queue", queue: { items: [makeQueueItem("s1", "c1")], claimed: [], edits: [] }, readSeq: 5 })).toBe("keep");
    expect(settleUncertainTakeBack(pending, { kind: "queue", queue: { items: [], claimed: ["s1"], edits: [] }, readSeq: 4 })).toBe("keep");
    expect(settleUncertainTakeBack(pending, { kind: "queue", queue: { items: [makeQueueItem("s1", "c1")], claimed: [], edits: [] }, readSeq: 6 })).toBe("drop");
    expect(settleUncertainTakeBack(pending, { kind: "queue", queue: { items: [], claimed: ["s1"], edits: [] }, readSeq: 6 })).toBe("drop");
    expect(settleUncertainTakeBack(pending, { kind: "queue", queue: { items: [], claimed: [], edits: [] }, readSeq: 6 })).toBe("keep");
  });
});
