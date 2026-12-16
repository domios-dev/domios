import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { transcriptRows } from "@codeterm/chat-core";
import {
  SHARED_CACHE_BUDGET_CHARS,
  sharedCacheBudget,
} from "@codeterm/chat-ui";
import { cachedMarkdownRender } from "../../../packages/chat-ui/src/markdownBlocks";
import { parsedMarkdown } from "../../../packages/chat-ui/src/markdownParse";
import { messageParts } from "../../../packages/chat-ui/src/messageParts";
import { getCachedMermaidRender, setCachedMermaidRender } from "../../../packages/chat-ui/src/MermaidBlock";
import {
  clearTranscriptWindows,
  commitTranscriptBatch,
  MAX_UNSUBSCRIBED_TRANSCRIPT_CHARS,
  readTranscriptWindow,
  setTranscriptAnchor,
  transcriptStoreStats,
  useTranscriptWindow,
} from "./transcriptStore";
import { createEnrichmentCache } from "./chatEnrichment";
import { chatChangesStore } from "./chatChangesStore";
import { createChatDocumentsModel } from "./chatDocumentsModel";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

beforeEach(() => {
  sharedCacheBudget.clearAll();
  clearTranscriptWindows();
  chatChangesStore.clear();
});

afterEach(() => {
  sharedCacheBudget.clearAll();
  clearTranscriptWindows();
  chatChangesStore.clear();
});

describe("shared cache memory budget and transcript unloading", () => {
  it("enforces ONE shared memory ceiling across markdown, parts, and Mermaid caches under a 50-tab workload", () => {
    for (let i = 0; i < 50; i++) {
      const prose = `# Heading ${i}\n\n` + `Paragraph ${i} `.repeat(600);
      parsedMarkdown(prose);
      messageParts(`msg-${i}`, prose);
      cachedMarkdownRender(`render-${i}`, prose.slice(0, 8_000), () => createElement("p", null, i));
      setCachedMermaidRender(`graph TD\nA${i}-->B${i}`, {
        svg: `<svg>${"x".repeat(45_000)}</svg>`,
      });
    }

    expect(sharedCacheBudget.totalChars()).toBeLessThanOrEqual(SHARED_CACHE_BUDGET_CHARS);
    // Oldest Mermaid diagram was evicted by global LRU under cross-pool pressure; newest remains warm.
    expect(getCachedMermaidRender("graph TD\nA0-->B0")).toBeUndefined();
    expect(getCachedMermaidRender("graph TD\nA49-->B49")).toBeDefined();
  });

  it("continues evicting past 0-char oldest entries until totalChars is back within budget", () => {
    parsedMarkdown("");
    messageParts("empty", "");
    cachedMarkdownRender("empty-render", "", () => createElement("span"));

    for (let i = 0; i < 30; i++) {
      setCachedMermaidRender(`graph LR\nX${i}-->Y${i}`, {
        svg: `<svg>${"m".repeat(60_000)}</svg>`,
      });
    }
    expect(sharedCacheBudget.totalChars()).toBeLessThanOrEqual(SHARED_CACHE_BUDGET_CHARS);
  });

  it("trims backfilled history on tail unmount, preserves anchored history, and bounds unsubscribed transcript chars", () => {
    const authority = { sourceSessionId: "s1", sessionBindingNonce: "n1" };
    const makeRows = (start: number, count: number, size: number) =>
      Array.from({ length: count }, (_, i) => ({
        id: `row-${start + i}`,
        type: "assistant" as const,
        content: "a".repeat(size),
      }));

    // Mount tab A at tail with tail snapshot + 2 backfilled older pages.
    function Reader({ tab }: { tab: string }) {
      useTranscriptWindow(tab);
      return null;
    }
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);

    act(() => {
      root.render(<Reader tab="tab-tail:s1" />);
      commitTranscriptBatch("tab-tail:s1", { kind: "snapshot", authority, range: { unit: "items", start: 200, end: 220 }, rows: makeRows(200, 20, 2_000) });
      commitTranscriptBatch("tab-tail:s1", { kind: "backfill", authority, range: { unit: "items", start: 100, end: 200 }, rows: makeRows(100, 100, 2_000) });
    });
    expect(transcriptRows(readTranscriptWindow("tab-tail:s1").transcript).length).toBe(120);

    // Unmount at tail (anchorKey === null): older backfill drops, tail stays ready for instant non-blank remount.
    act(() => { root.unmount(); });
    expect(transcriptRows(readTranscriptWindow("tab-tail:s1").transcript).length).toBe(20);
    expect(transcriptRows(readTranscriptWindow("tab-tail:s1").transcript)[0]?.id).toBe("row-200");

    // Mount tab B scrolled up (anchorKey set): unmounting preserves anchored history.
    const root2 = createRoot(host);
    act(() => {
      root2.render(<Reader tab="tab-anchored:s1" />);
      commitTranscriptBatch("tab-anchored:s1", { kind: "snapshot", authority, range: { unit: "items", start: 200, end: 220 }, rows: makeRows(200, 20, 2_000) });
      commitTranscriptBatch("tab-anchored:s1", { kind: "backfill", authority, range: { unit: "items", start: 100, end: 200 }, rows: makeRows(100, 100, 2_000) });
      setTranscriptAnchor("tab-anchored:s1", "row-120");
    });
    act(() => { root2.unmount(); });
    expect(transcriptRows(readTranscriptWindow("tab-anchored:s1").transcript).length).toBe(120);
    host.remove();

    // Flood 12 unsubscribed heavy windows: total unsubscribed chars stay strictly under MAX_UNSUBSCRIBED_TRANSCRIPT_CHARS.
    for (let t = 0; t < 12; t++) {
      commitTranscriptBatch(`heavy-${t}:s${t}`, {
        kind: "snapshot",
        authority: { sourceSessionId: `s${t}`, sessionBindingNonce: "n" },
        range: null,
        rows: makeRows(0, 20, 35_000), // ~700k chars per window
      });
    }
    expect(transcriptStoreStats().unsubscribedChars).toBeLessThanOrEqual(MAX_UNSUBSCRIBED_TRANSCRIPT_CHARS);
  });

  it("bounds enrichment, changes, and documents caches under a 30-tab workload", async () => {
    const enrichment = createEnrichmentCache(2048, 120_000);
    for (let i = 0; i < 10; i++) {
      const msg = { id: `m-${i}`, type: "assistant" as const, content: "z".repeat(40_000) };
      enrichment.set(msg, [{ msg, item: { kind: "message", message: msg }, origin: undefined }]);
    }
    // Oldest message was evicted by char budget well below the 2048 entry cap.
    expect(enrichment.get({ id: "m-0", type: "assistant", content: "z".repeat(40_000) })).toBeUndefined();
    expect(enrichment.get({ id: "m-9", type: "assistant", content: "z".repeat(40_000) })).toBeDefined();

    const docs = createChatDocumentsModel(async (paths) => ({ paths, home: null }));
    for (let i = 0; i < 30; i++) {
      chatChangesStore.set(`tab-${i}`, [
        { id: `u-${i}`, type: "user", content: "edit" },
        { id: `e-${i}`, type: "assistant", content: "", toolId: `t-${i}`, fileDiffs: [{ path: `f${i}.ts`, additions: 1, deletions: 0, hunks: [{ oldStart: 1, oldLines: 0, newStart: 1, newLines: 1, lines: ["+a"] }] }] },
      ]);
      docs.set(`tab-${i}`, [{ path: `/tmp/doc-${i}.md`, label: `doc-${i}.md` } as never]);
    }
    await Promise.resolve();
    // Oldest tabs evicted past 12-tab LRU cap; newest tabs remain warm.
    expect(chatChangesStore.get("tab-0").cumulative).toEqual([]);
    expect(chatChangesStore.get("tab-29").cumulative.length).toBe(1);
    expect(docs.get("tab-0").documents).toEqual([]);
    expect(docs.get("tab-29").documents.length).toBe(1);
  });
});
