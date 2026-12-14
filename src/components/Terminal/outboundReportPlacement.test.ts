import { describe, expect, finish, it } from "../../test/standaloneTest";
import { chatEntryTimeMs, messageTimeMs, normalizeEpochMs, placeOutboundReports } from "./outboundReportPlacement";
import { placeChatRails } from "./chatBodyVisibility";

const at = (ms: number | null) => ({ at: ms });
const timeOf = (m: { at: number | null }) => m.at;

describe("outbound report placement", () => {
  it("a report with newer messages after it is placed before them, not pinned to the bottom", () => {
    const messages = [at(100), at(200), at(300)];
    const { afterIndex, trailing } = placeOutboundReports(messages, timeOf, [250]);
    expect(afterIndex.get(1)).toEqual([0]);
    expect(trailing).toEqual([]);
  });

  it("a report newer than every message trails, because nothing exists to place it before", () => {
    const messages = [at(100), at(200)];
    const { afterIndex, trailing } = placeOutboundReports(messages, timeOf, [900]);
    expect(afterIndex.size).toBe(0);
    expect(trailing).toEqual([0]);
  });

  it("a report older than every message is placed before the first", () => {
    const messages = [at(500), at(600)];
    const { afterIndex } = placeOutboundReports(messages, timeOf, [100]);
    expect(afterIndex.get(-1)).toEqual([0]);
  });

  it("a report before a window with hidden older rows waits for that page instead of stacking at the top", () => {
    const messages = [at(500), at(600)];
    const bounds = { hiddenBefore: true, hiddenAfter: false };
    expect(placeOutboundReports(messages, timeOf, [100], undefined, bounds).afterIndex.size).toBe(0);
    const positions = { sourceMessageIds: ["old", "a", "b"], messageId: (m: { at: number | null }) => (m.at === 500 ? "a" : "b"),
      reportMessageIds: ["old", "a"] };
    const placed = placeOutboundReports(messages, timeOf, [100, 550], positions, bounds);
    expect([...placed.afterIndex.entries()]).toEqual([[0, [1]]]);
  });

  it("a report after a window with newer rows below it waits for those rows instead of trailing", () => {
    const messages = [at(100), at(200)];
    const bounds = { hiddenBefore: false, hiddenAfter: true };
    const timed = placeOutboundReports(messages, timeOf, [900, null], undefined, bounds);
    expect(timed.trailing).toEqual([1]);
    expect(timed.afterIndex.size).toBe(0);
    const positions = { sourceMessageIds: ["a", "b", "newer"], messageId: (m: { at: number | null }) => (m.at === 100 ? "a" : "b"),
      reportMessageIds: ["b", "newer"] };
    const anchored = placeOutboundReports(messages, timeOf, [150, 900], positions, bounds);
    expect([...anchored.afterIndex.entries()]).toEqual([[0, [0]]]);
  });

  it("an untimed report never reorders anything", () => {
    const messages = [at(100), at(200)];
    const { afterIndex, trailing } = placeOutboundReports(messages, timeOf, [null]);
    expect(afterIndex.size).toBe(0);
    expect(trailing).toEqual([0]);
  });

  it("untimed messages are skipped as anchors rather than treated as time zero", () => {
    const messages = [at(100), at(null), at(300)];
    const { afterIndex } = placeOutboundReports(messages, timeOf, [150]);
    expect(afterIndex.get(0)).toEqual([0]);
  });

  it("several reports keep their relative order inside one slot", () => {
    const messages = [at(100), at(400)];
    const { afterIndex } = placeOutboundReports(messages, timeOf, [200, 300]);
    expect(afterIndex.get(0)).toEqual([0, 1]);
  });

  // The structural cause of issue 443: with nothing to place against, every
  // stamped report trails, so the whole rail lands above the loading view.
  it("against a zero-length message list every stamped report falls into trailing", () => {
    const { afterIndex, trailing } = placeOutboundReports<{ at: number | null }>([], timeOf, [100, 200, 300]);
    expect(afterIndex.size).toBe(0);
    expect(trailing).toEqual([0, 1, 2]);
  });

  it("ISO timestamps convert and unparseable ones read as no position", () => {
    expect(messageTimeMs("1970-01-01T00:00:01.000Z")).toBe(1000);
    expect(messageTimeMs(undefined)).toBe(null);
    expect(messageTimeMs("not a date")).toBe(null);
  });

  // opencode stamps chat rows as numeric epoch-ms strings. Date.parse returns
  // NaN for them, so every row read as untimed and every report trailed.
  it("numeric epoch-ms message stamps place a report inline instead of trailing", () => {
    const messages = [
      { timestamp: "1770000000000" },
      { timestamp: "1770000060000" },
      { timestamp: "1770000120000" },
    ];
    const stampOf = ({ timestamp }: { timestamp: string }) => messageTimeMs(timestamp);
    const { afterIndex, trailing } = placeOutboundReports(messages, stampOf, [1770000090000]);
    expect(afterIndex.get(1)).toEqual([0]);
    expect(trailing).toEqual([]);
  });

  it("a report newer than every numeric-stamped message still trails", () => {
    const messages = [{ timestamp: "1770000000000" }, { timestamp: "1770000060000" }];
    const stampOf = ({ timestamp }: { timestamp: string }) => messageTimeMs(timestamp);
    const { afterIndex, trailing } = placeOutboundReports(messages, stampOf, [1770000120000]);
    expect(afterIndex.size).toBe(0);
    expect(trailing).toEqual([0]);
  });
});

describe("report timestamp unit normalization", () => {
  const isoWindow = [
    { at: messageTimeMs("2026-08-08T10:00:00.000Z") },
    { at: messageTimeMs("2026-08-08T10:05:00.000Z") },
    { at: messageTimeMs("2026-08-08T10:10:00.000Z") },
  ];

  it("a report the daemon stamped in epoch-seconds places after the ISO message that predates it, not above the window", () => {
    const reportEpochSeconds = Date.parse("2026-08-08T10:07:00.000Z") / 1000;
    const { afterIndex, trailing } = placeOutboundReports(
      isoWindow,
      timeOf,
      [normalizeEpochMs(reportEpochSeconds)],
    );
    expect(afterIndex.get(-1)).toBeUndefined();
    expect(afterIndex.get(1)).toEqual([0]);
    expect(trailing).toEqual([]);
  });

  it("a report genuinely older than the whole window still places before the first message", () => {
    const oldReportEpochSeconds = Date.parse("2020-01-01T00:00:00.000Z") / 1000;
    const { afterIndex, trailing } = placeOutboundReports(
      isoWindow,
      timeOf,
      [normalizeEpochMs(oldReportEpochSeconds)],
    );
    expect(afterIndex.get(-1)).toEqual([0]);
    expect(trailing).toEqual([]);
  });

  it("an already-milliseconds timestamp passes through unchanged", () => {
    const reportEpochMs = Date.parse("2026-08-08T10:07:00.000Z");
    expect(normalizeEpochMs(reportEpochMs)).toBe(reportEpochMs);
    const { afterIndex } = placeOutboundReports(isoWindow, timeOf, [normalizeEpochMs(reportEpochMs)]);
    expect(afterIndex.get(1)).toEqual([0]);
  });

  it("seconds convert once and non-numbers read as no position", () => {
    expect(normalizeEpochMs(1_770_000_000)).toBe(1_770_000_000_000);
    expect(normalizeEpochMs(null)).toBe(null);
    expect(normalizeEpochMs(undefined)).toBe(null);
    expect(normalizeEpochMs(Number.NaN)).toBe(null);
    expect(normalizeEpochMs("1770000000")).toBe(null);
  });
});


describe("report source positions", () => {
  it("uses source order only when a report has no timestamp", () => {
    const rows = [63, 65, 70, 71].map(seq => ({ id: `row-${seq}`, at: null }));
    const placed = placeOutboundReports(rows, timeOf, [null, null, null], {
      sourceMessageIds: rows.map(row => row.id), messageId: row => row.id, reportMessageIds: ["row-63", "row-65", "row-70"],
    });
    expect([...placed.afterIndex]).toEqual([[0, [0]], [1, [1]], [2, [2]]]);
    expect(placed.trailing).toEqual([]);
  });

  it("authoritative report time overrides a stale sender source position", () => {
    const rows = [{ id: "before", at: 100 }, { id: "after", at: 300 }];
    const placed = placeOutboundReports(rows, timeOf, [200], {
      sourceMessageIds: ["before", "after"], messageId: row => row.id, reportMessageIds: ["after"],
    });
    expect([...placed.afterIndex]).toEqual([[0, [0]]]);
  });

  it("timestamped host status falls back to same-session source position before later untimed rows", () => {
    const rows = [
      { id: "prompt", at: 100 },
      { id: "ack", at: null },
      { id: "work-1", at: null },
      { id: "tool-1", at: null },
    ];
    const positions = {
      sourceMessageIds: rows.map(row => row.id),
      messageId: (row: { id: string }) => row.id,
      reportMessageIds: ["ack"],
    };
    const placed = placeOutboundReports(rows, timeOf, [150], positions);
    expect([...placed.afterIndex]).toEqual([[1, [0]]]);
    expect(placed.trailing).toEqual([]);

    const allUntimed = rows.map(row => ({ ...row, at: null }));
    const placedUntimed = placeOutboundReports(allUntimed, timeOf, [150], positions);
    expect([...placedUntimed.afterIndex]).toEqual([[1, [0]]]);
    expect(placedUntimed.trailing).toEqual([]);
  });

  it("a stale earlier source anchor never pulls a newer timed report before a later timed row", () => {
    const rows = [{ id: "a", at: 100 }, { id: "b", at: 200 }];
    const placed = placeOutboundReports(rows, timeOf, [900], {
      sourceMessageIds: ["a", "b"], messageId: row => row.id, reportMessageIds: ["a"],
    });
    expect(placed.afterIndex.size).toBe(0);
    expect(placed.trailing).toEqual([0]);
  });

  it("respects hidden-window and session fences for timestamped source-anchored reports", () => {
    const visible = [{ id: "work-1", at: null }, { id: "work-2", at: null }];
    const olderHidden = placeOutboundReports(visible, timeOf, [150], {
      sourceMessageIds: ["ack-old", "work-1", "work-2"],
      messageId: row => row.id,
      reportMessageIds: ["ack-old"],
    }, { hiddenBefore: true, hiddenAfter: false });
    expect(olderHidden.afterIndex.size).toBe(0);
    expect(olderHidden.trailing).toEqual([]);

    const olderVisible = placeOutboundReports(visible, timeOf, [150], {
      sourceMessageIds: ["ack-old", "work-1", "work-2"],
      messageId: row => row.id,
      reportMessageIds: ["ack-old"],
    }, { hiddenBefore: false, hiddenAfter: false });
    expect([...olderVisible.afterIndex]).toEqual([[-1, [0]]]);
    expect(olderVisible.trailing).toEqual([]);

    const newerHidden = placeOutboundReports(visible, timeOf, [150, 160], {
      sourceMessageIds: ["work-1", "work-2", "work-3"],
      messageId: row => row.id,
      reportMessageIds: ["work-2", "work-3"],
    }, { hiddenBefore: false, hiddenAfter: true });
    expect([...newerHidden.afterIndex]).toEqual([[1, [0]]]);
    expect(newerHidden.trailing).toEqual([]);

    const foreignSessionFiltered = placeOutboundReports(visible, timeOf, [150], {
      sourceMessageIds: ["work-1", "work-2"],
      messageId: row => row.id,
      reportMessageIds: [null],
    });
    expect(foreignSessionFiltered.afterIndex.size).toBe(0);
    expect(foreignSessionFiltered.trailing).toEqual([0]);
  });
});

it("places a hidden issuing tool after the preceding visible source row", () => {
  const rows = [{ id: "before", at: null }, { id: "after", at: null }];
  const placed = placeOutboundReports(rows, timeOf, [null], {
    sourceMessageIds: ["before", "report-tool", "after"], messageId: row => row.id, reportMessageIds: ["report-tool"],
  });
  expect([...placed.afterIndex]).toEqual([[0, [0]]]);
  expect(placed.trailing).toEqual([]);
});

describe("answered ask sequence across live tool timestamps and eviction", () => {
  it("anchors an earlier answered ask before later live tool rows whose time lives in toolStartedAtMs", () => {
    const t0918 = Date.parse("2026-12-12T09:18:00.000Z");
    const t0919 = Date.parse("2026-12-12T09:19:00.000Z");
    const t1022 = Date.parse("2026-12-12T10:22:00.000Z");
    const entries = [
      { msg: { id: "m-0918", timestamp: new Date(t0918).toISOString() } },
      { msg: { id: "tool-1022", toolStartedAtMs: t1022, toolCompletedAtMs: t1022 + 5_000 } },
      { msg: { id: "reply-1022" } },
    ];
    const placed = placeChatRails({
      visible: true,
      hiddenBefore: false,
      hiddenAfter: false,
      messages: entries,
      messageTimeMs: chatEntryTimeMs,
      reportTimes: [],
      askTimes: [t0919],
    });
    expect([...placed.asks.afterIndex.entries()]).toEqual([[0, [0]]]);
    expect(placed.asks.trailing).toEqual([]);
  });

  it("uses askPositions when surrounding messages are untimed and hides older asks behind evicted history", () => {
    const t0919 = Date.parse("2026-12-12T09:19:00.000Z");
    const t1022 = Date.parse("2026-12-12T10:22:00.000Z");
    const untimed = [
      { msg: { id: "ask-origin", timestamp: undefined } },
      { msg: { id: "later-work", timestamp: undefined } },
    ];
    const anchored = placeChatRails({
      visible: true,
      hiddenBefore: false,
      hiddenAfter: false,
      messages: untimed,
      messageTimeMs: (entry) => chatEntryTimeMs(entry),
      reportTimes: [],
      askTimes: [t0919],
      askPositions: {
        sourceMessageIds: ["ask-origin", "later-work"],
        messageId: ({ msg }) => msg.id,
        reportMessageIds: ["ask-origin"],
      },
    });
    expect([...anchored.asks.afterIndex.entries()]).toEqual([[0, [0]]]);
    expect(anchored.asks.trailing).toEqual([]);

    const afterEviction = placeChatRails({
      visible: true,
      hiddenBefore: true,
      hiddenAfter: false,
      messages: [{ msg: { id: "tail-1022", timestamp: new Date(t1022).toISOString() } }],
      messageTimeMs: chatEntryTimeMs,
      reportTimes: [],
      askTimes: [t0919],
    });
    expect(afterEviction.asks.afterIndex.size).toBe(0);
    expect(afterEviction.asks.trailing).toEqual([]);
  });
});

finish();
