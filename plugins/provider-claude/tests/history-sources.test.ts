import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ChatMsg } from "@codeterm/plugin-sdk";
import { foldCompactionRows } from "../../../packages/chat-core/src/compactionFold";
import { beginHostAttach, beginHostBackfill, createHostList, receiveHostBackfill, receiveHostChange, receiveHostPage } from "../../../packages/chat-core/src/hostTranscriptModel";
import type { HostTranscriptRow } from "../../../packages/chat-core/src/hostTranscript";
import { reduceToolEvents } from "../../../packages/chat-core/src/toolEvents";
import type { NormalizedChatMessage } from "../../../packages/chat-core/src/types";
import { mapHistoryMessages } from "../sdk-host/messages.mjs";
import {
  MAX_RECORD_BYTES, StaleHistoryCursor, WINDOW_BYTES, holdsUserMessage, markTranscript, readHistoryPage, userMessagesSince,
} from "../sdk-host/transcriptWindow.mjs";
import { runtimeStoredRecords } from "../src/runtimeStoredHistory";
import { scriptedSession, SESSION, storeTranscript } from "./scripted-session";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "claude-history-"));
const cwd = path.join(root, "work");
const env = { CLAUDE_CONFIG_DIR: path.join(root, "config") };
const ROWS = 200;

type Entry = Record<string, any>;
const store = (records: readonly object[]) => storeTranscript(env.CLAUDE_CONFIG_DIR, cwd, SESSION, records);
const page = (cursor: string | null = null, rows = ROWS) => readHistoryPage(env, { cwd, sessionId: SESSION, cursor, rows });
const project = (records: object[]): ChatMsg[] =>
  mapHistoryMessages(records, { isSubagent: false, secrets: [], expectedSessionId: SESSION }) as ChatMsg[];
const rowIds = (rows: readonly { id: string }[]) => rows.map((row) => row.id);

async function hostPages(rows = ROWS): Promise<ChatMsg[][]> {
  const pages: ChatMsg[][] = [];
  let cursor: string | null = null;
  do {
    const read: { records: object[]; nextCursor: string | null } = await page(cursor, rows);
    assert.notEqual(read.nextCursor, cursor ?? "", "a page always makes progress");
    pages.unshift(project(read.records));
    cursor = read.nextCursor;
  } while (cursor);
  return pages;
}

/** Byte windows of whole records, as the daemon reads them for the chat window. */
function storedWindow(file: string, before: number, bytes: number) {
  const data = fs.readFileSync(file).subarray(0, before);
  let start = data.length;
  while (start > 0) {
    const previous = data.lastIndexOf(10, start - 2) + 1;
    if (start < data.length && data.length - previous > bytes) break;
    start = previous;
  }
  const records = data.subarray(start).toString("utf8").trimEnd().split("\n")
    .map((line, row) => ({ row, offset: start, value: JSON.parse(line) }));
  return { start, end: before, rows: runtimeStoredRecords(SESSION, records as any) as unknown as NormalizedChatMessage[] };
}

function numbered(rows: readonly NormalizedChatMessage[], startSeq = 0): HostTranscriptRow[] {
  return rows.map((row, index) => ({ ...row, seq: startSeq + index }));
}

/** The chat window: newest stored page, then the live cache tail, then older pages until the first message. */
function openAndPageToTop(file: string, liveTail: ChatMsg[], bytes: number) {
  const chunks: Array<{ start: number; end: number; rows: NormalizedChatMessage[] }> = [];
  for (let before = fs.statSync(file).size; before > 0;) {
    const chunk = storedWindow(file, before, bytes);
    chunks.unshift(chunk);
    before = chunk.start;
  }
  const allStored = chunks.flatMap(chunk => chunk.rows);
  const byId = new Map(allStored.map((row, index) => [row.id, index]));
  let offset = allStored.length - chunks[chunks.length - 1].rows.length;
  const attaching = beginHostAttach(createHostList());
  let state = receiveHostPage(attaching, attaching.generation, {
    epoch: SESSION, revision: 1, rows: numbered(chunks[chunks.length - 1].rows, offset),
    start: offset, end: allStored.length, older: chunks.length > 1 ? "available" : "complete",
  });
  const liveUpserts: HostTranscriptRow[] = (liveTail as unknown as NormalizedChatMessage[]).map((row, index) => ({
    ...row, seq: byId.get(row.id) ?? allStored.length + index,
  }));
  state = receiveHostChange(state, { epoch: SESSION, revision: 2, upserts: liveUpserts, removals: [], appends: [] });
  let pages = 1;
  for (let index = chunks.length - 2; index >= 0; index -= 1) {
    const end = offset;
    offset -= chunks[index].rows.length;
    const begun = beginHostBackfill(state);
    assert.ok(begun.token, "an open cursor always loads more");
    state = receiveHostBackfill(begun.state, begun.token, {
      epoch: SESSION, revision: 2, rows: numbered(chunks[index].rows, offset),
      start: offset, end, older: index > 0 ? "available" : "complete",
    });
    pages += 1;
  }
  return { rows: foldCompactionRows([...state.rows]), pages };
}

try {
  for (const [turns, compactions] of [[70, []], [70, [24, 48]]] as const) {
    const session = scriptedSession(turns, [...compactions], cwd);
    const file = store(session.records);
    const id = new Map(session.records.map((record) => [record.uuid, record]));
    const whole = project((await page(null, 100_000)).records);

    // One page that spans the file is the oracle for content: every turn, marker and visible notice once, in order.
    const texts = whole.filter((row) => row.type === "user" || row.type === "assistant").map((row) => row.content);
    const turnTexts = Array.from({ length: turns }, (_, index) => [`question ${index + 1}`, `answer ${index + 1}`]).flat();
    assert.deepEqual(texts, [
      ...turnTexts, "unanswered question", "next question", "opaque failure",
      "<command-name>/opaque</command-name>", "opaque command output",
    ]);
    assert.ok(id.has(session.bookkeeping));
    assert.equal(new Set(rowIds(whole)).size, whole.length);
    const markers = whole.filter((row) => row.systemSubtype === "compact_boundary");
    assert.equal(markers.length, compactions.length);
    markers.forEach((marker, index) => {
      const before = whole.slice(0, whole.indexOf(marker)).filter((row) => row.type === "assistant");
      assert.equal(before.at(-1)!.content, `answer ${compactions[index]}`);
    });

    const pages = await hostPages();
    assert.ok(pages.length > 1);
    assert.deepEqual(rowIds(pages.flat()), rowIds(whole));
    assert.ok(pages.flat().every((row) => row.type !== "tool_call" || row.toolPairing === "paired"));

    // After a restart only the newest live page is cached; a reload repeats the same attach with a fuller cache.
    const singlePage = foldCompactionRows(whole as unknown as NormalizedChatMessage[]);
    for (const liveTail of [pages.at(-1)!, pages.slice(-2).flat()]) {
      const opened = openAndPageToTop(file, liveTail, 24 * 1024);
      assert.ok(opened.pages > 2);
      // A result whose call is in an older window is its own row until the chat joins them.
      assert.deepEqual(rowIds(opened.rows.filter((row) => row.type !== "tool_result")), rowIds(singlePage));
      const foldedMarkers = opened.rows.filter((row) => row.systemSubtype === "compact_boundary");
      assert.deepEqual(
        foldedMarkers.map((row) => [row.id, row.isCompactSummary, row.collapsed, row.content]),
        compactions.map((turn, index) => [markers[index].id, true, true, `summary ${turn}`]),
      );
      const shown = (rows: readonly unknown[]) => reduceToolEvents(rows as NormalizedChatMessage[])
        .flatMap((item) => item.kind === "tool" ? item.event.toolRun?.members ?? [item.event] : [])
        .map((event) => [event.id, event.result, event.status]);
      assert.deepEqual(shown(opened.rows), shown(whole));
    }
    if (compactions.length > 0) {
      // A page boundary landing directly between compact_boundary and compact_summary preserves the summary before and after paging.
      const rawBytes = fs.readFileSync(file);
      const summaryId = whole[whole.indexOf(markers[0]) + 1].id;
      const splitOffset = rawBytes.lastIndexOf(10, rawBytes.indexOf(Buffer.from(summaryId))) + 1;
      const newerRecords = rawBytes.subarray(splitOffset).toString("utf8").trimEnd().split("\n")
        .map((line, row) => ({ row, offset: splitOffset, value: JSON.parse(line) }));
      const olderRecords = rawBytes.subarray(0, splitOffset).toString("utf8").trimEnd().split("\n")
        .map((line, row) => ({ row, offset: 0, value: JSON.parse(line) }));
      const olderStored = runtimeStoredRecords(SESSION, olderRecords as any) as unknown as NormalizedChatMessage[];
      const newerStored = runtimeStoredRecords(SESSION, newerRecords as any) as unknown as NormalizedChatMessage[];
      const splitAttaching = beginHostAttach(createHostList());
      let splitState = receiveHostPage(splitAttaching, splitAttaching.generation, {
        epoch: SESSION, revision: 1, rows: numbered(newerStored, olderStored.length),
        start: olderStored.length, end: olderStored.length + newerStored.length, older: "available",
      });
      const beforeBackfill = foldCompactionRows([...splitState.rows]).find((row) => row.id === summaryId);
      assert.equal(beforeBackfill?.timelineMarker?.kind, "context_compaction");
      assert.equal(beforeBackfill?.isCompactSummary, true);
      assert.equal(beforeBackfill?.content, `summary ${compactions[0]}`);
      const begun = beginHostBackfill(splitState);
      splitState = receiveHostBackfill(begun.state, begun.token!, {
        epoch: SESSION, revision: 1, rows: numbered(olderStored, 0),
        start: 0, end: olderStored.length, older: "complete",
      });
      const splitRows = foldCompactionRows([...splitState.rows]);
      assert.deepEqual(rowIds(splitRows.filter((row) => row.type !== "tool_result")), rowIds(singlePage));
      assert.equal(splitRows.find((row) => row.id === markers[0].id)?.content, `summary ${compactions[0]}`);
    }
  }

  const user = (uuid: string, parentUuid: string | null, content: unknown, fields: Entry = {}): Entry =>
    ({ type: "user", uuid, parentUuid, sessionId: SESSION, message: { role: "user", content }, ...fields });
  const answer = (uuid: string, parentUuid: string, content: unknown[] = [{ type: "text", text: uuid }]): Entry =>
    ({ type: "assistant", uuid, parentUuid, sessionId: SESSION, message: { id: `m-${uuid}`, role: "assistant", content } });
  const uuids = (read: { records: Entry[] }) => read.records.map((record) => record.uuid);
  const allUuids = async (rows: number) => {
    const found: string[][] = [];
    let cursor: string | null = null;
    do {
      const read: any = await page(cursor, rows);
      found.unshift(uuids(read));
      cursor = read.nextCursor;
    } while (cursor);
    return found.flat();
  };

  // A cursor outlives appended rows, and refuses a file that was replaced, cut short or removed.
  {
    const records = [1, 2, 3, 4].flatMap((turn) => [user(`u${turn}`, turn > 1 ? `a${turn - 1}` : null, "q"), answer(`a${turn}`, `u${turn}`)]);
    const file = store(records);
    const newest = await page(null, 2);
    assert.deepEqual(uuids(newest), ["u4", "a4"]);
    fs.appendFileSync(file, `${JSON.stringify(user("u5", "a4", "q"))}\n{"type":"assistant","uuid":"partial`);
    assert.deepEqual(uuids(await page(newest.nextCursor, 2)), ["u3", "a3"]);
    assert.deepEqual(uuids(await page(null, 1)), ["u5"], "an unfinished record is not read");
    store(records.map((record) => ({ ...record, uuid: `other-${record.uuid}` })));
    await assert.rejects(page(newest.nextCursor, 2), StaleHistoryCursor);
    store(records.slice(0, 2));
    await assert.rejects(page(newest.nextCursor, 2), StaleHistoryCursor);
    fs.rmSync(file);
    await assert.rejects(page(newest.nextCursor, 2), StaleHistoryCursor);
    assert.deepEqual(await page(), { records: [], nextCursor: null });
    await assert.rejects(page("200"), StaleHistoryCursor);
  }

  // A branch the conversation left stays out, also when it spans pages; parallel tool results are no branch.
  {
    const call = (id: string) => ({ type: "tool_use", id, name: "Read", input: {} });
    const result = (uuid: string, parent: string, id: string) =>
      user(uuid, parent, [{ type: "tool_result", tool_use_id: id, content: "ok" }]);
    store([
      user("u1", null, "q"), answer("a1", "u1"),
      user("left1", "a1", "q"), answer("left-a1", "left1"), user("left2", "left-a1", "q"), answer("left-a2", "left2"),
      user("u2", "a1", "q"), answer("c1", "u2", [call("t1")]), answer("c2", "c1", [call("t2")]),
      result("r1", "c1", "t1"), result("r2", "c2", "t2"), answer("a2", "r2"),
      user("u3", "r1", "q"),
    ]);
    const expected = ["u1", "a1", "u2", "c1", "c2", "r1", "r2", "a2", "u3"];
    for (const rows of [1, 3, 100]) assert.deepEqual(await allUuids(rows), expected, `rows ${rows}`);

    store([user("u1", null, "q"), answer("a1", "u1"), user("u2", "a1", "q"), answer("a2", "u2"), user("u3", "gone", "q")]);
    for (const rows of [1, 3, 100]) {
      assert.deepEqual(await allUuids(rows), ["u1", "a1", "u2", "a2", "u3"], "a parent found nowhere hides nothing");
    }
  }

  // Records of another session or a sub-agent are not this conversation; a queued prompt is, under the id it was sent with.
  {
    store([
      user("u1", null, "q"),
      user("foreign", null, "q", { sessionId: "other" }),
      user("side", null, "q", { isSidechain: true }),
      { type: "attachment", uuid: "q-row", sessionId: SESSION, attachment: { type: "queued_command", prompt: "more", source_uuid: "q-sent", commandMode: "prompt" } },
      { type: "attachment", uuid: "task", sessionId: SESSION, attachment: { type: "queued_command", prompt: "done", commandMode: "task-notification" } },
      answer("a1", "u1"),
    ]);
    assert.deepEqual(rowIds(project((await page()).records)), ["u1", "q-sent", "m-a1:text:0"]);
    assert.equal(await holdsUserMessage(env, { cwd, sessionId: SESSION }, "q-sent"), true);
    assert.equal(await holdsUserMessage(env, { cwd, sessionId: SESSION }, "foreign"), false);
  }

  // A stored page joins a result to its call across windows, and shows a large record from the message the host kept.
  {
    const stored = (value: Entry, oversized = false) =>
      runtimeStoredRecords(SESSION, [{ row: 0, offset: 7, value, ...(oversized ? { oversized } : {}) }] as any) as unknown as NormalizedChatMessage[];
    const call = stored(answer("a1", "u1", [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "ls" } }]));
    const result = stored(user("r1", "a1", [{ type: "tool_result", tool_use_id: "t1", content: "failed", is_error: true }]), true);
    const joined = reduceToolEvents([...call, ...result]);
    assert.equal(joined.length, 1);
    assert.ok(joined[0].kind === "tool" && joined[0].event.id === "t1");
    assert.deepEqual([joined[0].event.result, joined[0].event.status], ["failed", "error"]);
    assert.deepEqual(reduceToolEvents(result), [], "a result waits for its call instead of showing alone");
    const live = reduceToolEvents([{ ...call[0], toolResult: "failed, as the live session told it" }, ...result]);
    assert.ok(live[0].kind === "tool" && live[0].event.result === "failed, as the live session told it");

    const image = { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBO\n[truncated]" } };
    const [large] = stored(user("u-image", null, [{ type: "text", text: "what is this" }, image]), true);
    assert.deepEqual([large.id, large.type, large.content, large.attachments?.length], ["u-image", "user", "what is this", 1]);
    const [lost] = stored({ type: "user", uuid: "u-lost", sessionId: SESSION }, true);
    assert.deepEqual([lost.id, lost.type], ["u-lost", "system"]);
  }

  // Records larger than a window are read alone; one past the limit keeps its place and id.
  {
    const large = "x".repeat(WINDOW_BYTES + 10);
    store([
      user("u1", null, "q"), answer("a1", "u1"),
      user("large", "a1", large), answer("a2", "large"),
      user("huge", "a2", "y".repeat(MAX_RECORD_BYTES)), answer("a3", "huge"),
    ]);
    const rows = (await hostPages()).flat();
    assert.deepEqual(rowIds(rows), ["u1", "m-a1:text:0", "large", "m-a2:text:0", "huge", "m-a3:text:0"]);
    assert.equal(rows[2].content.length, large.length);
    assert.equal(rows[4].type, "system");
  }
  // Merged mid-turn user sends (Claude CLI keeps the last send's uuid on record.uuid and earlier sends in mergedSendUuids,
  // while message.content stays in chronological order) split into separate user rows in arrival order across both readers and reload.
  {
    const mergedRecord = {
      type: "user",
      uuid: "u-m3",
      mergedSendUuids: ["u-m2"],
      parentUuid: "a-m1",
      sessionId: SESSION,
      timestamp: "2026-12-15T13:52:16.218Z",
      message: {
        role: "user",
        content: [
          { type: "text", text: "Reply with only AUTO_Q3_M2_ANS.\n" },
          { type: "text", text: "Reply with only AUTO_Q3_M3_ANS." },
        ],
      },
    };
    const mergedThree = {
      type: "user",
      uuid: "u-m6",
      mergedSendUuids: ["u-m4", "u-m5"],
      parentUuid: "a-m2",
      sessionId: SESSION,
      timestamp: "2026-12-15T13:52:20.000Z",
      message: {
        role: "user",
        content: [
          { type: "text", text: "fourth\n" },
          { type: "text", text: "fifth\n" },
          { type: "text", text: "sixth" },
        ],
      },
    };
    const file = store([
      user("u-m1", null, "Reply with only AUTO_Q3_M1_ANS."),
      answer("a-m1", "u-m1"),
      mergedRecord,
      answer("a-m2", "u-m3"),
      mergedThree,
      answer("a-m3", "u-m6"),
    ]);
    const fromHost = (await hostPages()).flat();
    const fromStored = storedWindow(file, fs.statSync(file).size, 256 * 1024).rows;
    const expectedUsers = [
      ["u-m1", "Reply with only AUTO_Q3_M1_ANS."],
      ["u-m2", "Reply with only AUTO_Q3_M2_ANS."],
      ["u-m3", "Reply with only AUTO_Q3_M3_ANS."],
      ["u-m4", "fourth"],
      ["u-m5", "fifth"],
      ["u-m6", "sixth"],
    ];
    for (const rows of [fromHost, fromStored]) {
      const users = rows.filter((row) => row.type === "user");
      assert.deepEqual(
        users.map((row) => [row.id, row.content]),
        expectedUsers,
      );
    }
    const storedNumbered = numbered(fromStored, 0);
    const seqById = new Map(storedNumbered.map(row => [row.id, row.seq]));
    const liveOverlay: HostTranscriptRow[] = [
      { id: "u-m2", seq: seqById.get("u-m2")!, type: "user", content: "Reply with only AUTO_Q3_M2_ANS." },
      { id: "u-m3", seq: seqById.get("u-m3")!, type: "user", content: "Reply with only AUTO_Q3_M3_ANS." },
    ];
    const reloadAttaching = beginHostAttach(createHostList());
    let reloaded = receiveHostPage(reloadAttaching, reloadAttaching.generation, {
      epoch: SESSION, revision: 1, rows: storedNumbered, start: 0, end: storedNumbered.length, older: "complete",
    });
    reloaded = receiveHostChange(reloaded, {
      epoch: SESSION, revision: 2, upserts: liveOverlay, removals: [], appends: [],
    });
    assert.deepEqual(
      reloaded.rows.filter((row) => row.type === "user").map((row) => [row.id, row.content]),
      expectedUsers,
    );
    assert.equal(await holdsUserMessage(env, { cwd, sessionId: SESSION }, "u-m2"), true);
    assert.equal(await holdsUserMessage(env, { cwd, sessionId: SESSION }, "u-m3"), true);
    const emptyMark = { file: null, offset: 0, persisted: false };
    const found = await userMessagesSince(env, { cwd, sessionId: SESSION }, emptyMark, ["u-m2", "u-m3", "u-missing"]);
    assert.deepEqual([...(found ?? [])].sort(), ["u-m2", "u-m3"]);
    const afterMark = await markTranscript(env, { cwd, sessionId: SESSION, persisted: true });
    assert.deepEqual([...((await userMessagesSince(env, { cwd, sessionId: SESSION, persisted: true }, afterMark, ["u-m3"])) ?? [])], []);
  }
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
console.log("history-sources.test.ts: all assertions passed");
