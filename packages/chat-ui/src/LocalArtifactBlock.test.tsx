import assert from "node:assert/strict";
import test from "node:test";
import { act, useLayoutEffect } from "react";
import { RichMarkdown, LocalArtifactScope, configureLocalArtifactLoader, mount } from "./dsBlocks.testdata";
import { createLocalArtifactMemory } from "./localArtifactMemory";

const yaml = "name: com.example/research-desk\nversion: 2.1.0\nrequires:\n  harnesses: [claude, codex]\n";
const never = () => new Promise<never>(() => {});

test("a remounted document preview shows its loaded file at once while it revalidates", async () => {
  const view = await mount();
  const reads: string[] = [];
  const committed: string[] = [];
  // Records the preview as first committed, before any effect could swap a placeholder for the file.
  function FirstLayout() {
    useLayoutEffect(() => { committed.push(view.host.textContent ?? ""); }, []);
    return null;
  }
  const preview = (tabId: string) => <LocalArtifactScope tabId={tabId}><RichMarkdown text={'<ds-document src="/teams/remount.yaml" />'} /><FirstLayout /></LocalArtifactScope>;
  try {
    configureLocalArtifactLoader(async (path) => { reads.push(path); return { data: yaml, media_type: "text/plain" }; });
    await view.render(preview("owner"));
    assert.ok(view.host.textContent?.includes("research-desk"));
    await view.render(null);

    configureLocalArtifactLoader((path) => { reads.push(path); return never(); });
    await view.render(preview("owner"));
    const remount = committed.at(-1) ?? "";
    assert.ok(remount.includes("research-desk") && !remount.includes("Loading…"), "the remount commits the loaded file, not a placeholder");
    assert.ok(view.host.textContent?.includes("research-desk"));
    assert.equal(reads.length, 2, "the remount still revalidates the file");
    await view.render(null);

    await view.render(preview("other"));
    assert.ok(committed.at(-1)?.includes("Loading…") && view.host.textContent?.includes("Loading…"), "another tab's scope never sees the remembered file");
  } finally { await view.close(); configureLocalArtifactLoader(null); }
});

test("yaml documents and fenced yaml blocks render with syntax tokens", async () => {
  const view = await mount();
  try {
    for (const path of ["/teams/highlight.yaml", "/teams/highlight.yml"]) {
      configureLocalArtifactLoader(async () => ({ data: yaml, media_type: "text/plain" }));
      await view.render(<LocalArtifactScope tabId="owner"><RichMarkdown text={`<ds-document src="${path}" />`} /></LocalArtifactScope>);
      const document = view.host.querySelector('[data-testid="chat-ds-document"]');
      assert.equal(document?.querySelector("[data-code-language]")?.getAttribute("data-code-language"), "yaml", path);
      assert.ok(document?.querySelector(".token.atrule"), `${path} keys are highlighted`);
      await view.render(null);
    }
    await view.render(<RichMarkdown text={"```yaml\n" + yaml + "```"} />);
    assert.ok(view.host.querySelector('[data-code-language="yaml"] .token.atrule'), "fenced yaml keys are highlighted");
  } finally { await view.close(); configureLocalArtifactLoader(null); }
});

test("a document keeps its accessible viewport through loading, long content, failure and retry", async () => {
  const view = await mount();
  let deliver!: (file: { data: string; media_type: string }) => void;
  configureLocalArtifactLoader(() => new Promise(resolve => { deliver = resolve; }));
  try {
    await view.render(<LocalArtifactScope tabId="owner"><RichMarkdown text={'<ds-document src="/work/late.txt" />'} /></LocalArtifactScope>);
    const region = view.host.querySelector<HTMLElement>('[role="region"][aria-label="late.txt"]')!;
    const card = view.host.querySelector<HTMLElement>('[data-testid="chat-ds-document"]')!;
    assert.ok(region);
    const reserved = card.style.height;
    assert.equal(reserved, "176px");
    await act(async () => deliver({ data: "opaque line\n".repeat(500) + "last source line", media_type: "text/plain" }));
    assert.ok(region.textContent?.includes("last source line"), "full content remains available inside the viewport");
    assert.equal(card.style.height, reserved);
    configureLocalArtifactLoader(async () => { throw new Error("opaque document failure"); });
    await act(async () => view.host.querySelector<HTMLButtonElement>('[aria-label="Fullscreen late.txt"]')!.click());
    await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Actions for late.txt"]')!.click());
    await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Reload late.txt"]')!.click());
    assert.ok(region.querySelector('[role="alert"]'));
    await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Close fullscreen viewer"]')!.click());
    assert.equal(card.style.height, reserved);
    configureLocalArtifactLoader(async () => ({ data: "recovered source", media_type: "text/plain" }));
    const retry = Array.from(region.querySelectorAll("button")).find(button => button.textContent === "Try again")!;
    await act(async () => retry.click());
    assert.ok(region.textContent?.includes("recovered source"));
    assert.equal(card.style.height, reserved);
  } finally { await view.close(); configureLocalArtifactLoader(null); }
});

test("table preview has only its file header, with filtering, raw source and counts in the reader", async () => {
  const view = await mount();
  configureLocalArtifactLoader(async () => ({ data: "name,value\nalpha,1\n", media_type: "text/csv" }));
  try {
    await view.render(<LocalArtifactScope tabId="owner"><RichMarkdown text={'<ds-document src="/work/sample.csv" />'} /></LocalArtifactScope>);
    assert.ok(view.host.textContent?.includes("sample.csv"));
    assert.ok(!view.host.textContent?.includes("/work/sample.csv"));
    assert.ok(view.host.querySelector('th[aria-label="Row number"]'));
    assert.equal(view.host.querySelector('[aria-label="Filter table rows"]'), null);
    assert.equal(view.host.querySelector('[aria-label="View raw source"]'), null);
    const table = view.host.querySelector("table");
    const opener = view.host.querySelector<HTMLButtonElement>('[aria-label="Fullscreen sample.csv"]')!;
    await act(async () => { opener.focus(); opener.click(); });
    const reader = document.querySelector('[role="dialog"]')!;
    assert.equal(reader.querySelector("table"), table, "opening the reader retains the table instance");
    assert.ok(reader.querySelector('[aria-label="Filter table rows"]'));
    assert.ok(reader.textContent?.includes("1 row"));
    const raw = reader.querySelector<HTMLButtonElement>('[aria-label="View raw source"]')!;
    await act(async () => raw.click());
    assert.ok(reader.textContent?.includes("name,value"));
    await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Close fullscreen viewer"]')!.click());
    assert.ok(view.host.querySelector("table"), "the compact preview returns to the table");
    assert.equal(document.activeElement, opener);
  } finally { await view.close(); configureLocalArtifactLoader(null); }
});

test("preview memory evicts the least recently used file by count and size", () => {
  const file = (data: string) => ({ data, media_type: "text/plain" });
  const memory = createLocalArtifactMemory(2, 10);
  memory.set("a", file("aaa"));
  memory.set("b", file("bbb"));
  assert.ok(memory.get("a"));
  memory.set("c", file("ccc"));
  assert.equal(memory.get("b"), null, "the least recently read entry leaves first");
  memory.set("d", file("dddddddd"));
  assert.deepEqual([memory.get("a"), memory.get("c")], [null, null], "size bound evicts older entries");
  memory.set("huge", file("x".repeat(11)));
  assert.equal(memory.get("huge"), null, "a file above the whole bound is never kept");
  assert.ok(memory.get("d"));
});
