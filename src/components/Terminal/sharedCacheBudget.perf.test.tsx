import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  SHARED_CACHE_BUDGET_CHARS,
  sharedCacheBudget,
} from "@codeterm/chat-ui";
import { cachedMarkdownRender } from "../../../packages/chat-ui/src/markdownBlocks";
import { parsedMarkdown } from "../../../packages/chat-ui/src/markdownParse";
import { messageParts } from "../../../packages/chat-ui/src/messageParts";
import { getCachedMermaidRender, setCachedMermaidRender } from "../../../packages/chat-ui/src/MermaidBlock";
import {
  clearHostChatPictures,
  estimateHostChatChars,
  hostChatScope,
  readHostChatPicture,
  retainHostChatPicture,
  rememberHostChatPicture,
} from "./hostChatPictures";
import { beginHostAttach, createHostList, receiveHostPage } from "@codeterm/chat-core";
import { hostPage, hostRow, seedHostPicture } from "./hostTranscript.testSupport";
import { createEnrichmentCache } from "./chatEnrichment";
import { chatChangesStore } from "./chatChangesStore";
import { createChatDocumentsModel } from "./chatDocumentsModel";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

beforeEach(() => {
  sharedCacheBudget.clearAll();
  clearHostChatPictures();
  chatChangesStore.clear();
});

afterEach(() => {
  sharedCacheBudget.clearAll();
  clearHostChatPictures();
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

  it("protects retained tab pictures and bounds idle hostChatPictures memory under heavy multi-tab load", () => {
    const makeRows = (start: number, count: number, size: number) =>
      Array.from({ length: count }, (_, i) => hostRow(`row-${start + i}`, start + i, "a".repeat(size)));
    const retainedScope = hostChatScope("tab-retained", "s1", "n1");
    const release = retainHostChatPicture(retainedScope, "tab-retained");
    const attaching = beginHostAttach(createHostList());
    rememberHostChatPicture(retainedScope, receiveHostPage(attaching, attaching.generation, hostPage(makeRows(0, 20, 2_000))));

    // Flood 12 idle heavy pictures (~700k chars each): total idle chars stay strictly under 3,000,000 while retained survives.
    for (let t = 0; t < 12; t++) {
      seedHostPicture(`heavy-${t}`, `s${t}`, "n", hostPage(makeRows(0, 20, 35_000), { epoch: `ep-${t}` }));
    }
    try {
      expect(readHostChatPicture(retainedScope).rows.length).toBe(20);
      let idleChars = 0;
      for (let t = 0; t < 12; t++) idleChars += estimateHostChatChars(`heavy-${t}`);
      expect(idleChars).toBeLessThanOrEqual(3_000_000);
      expect(readHostChatPicture(hostChatScope("heavy-0", "s0", "n")).rows.length).toBe(0);
      expect(readHostChatPicture(hostChatScope("heavy-11", "s11", "n")).rows.length).toBe(20);
    } finally {
      release();
    }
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
