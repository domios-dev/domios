import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { Window } from "happy-dom";
import { RichMarkdown } from "./MarkdownBody";
import { parsedMarkdown } from "./markdownParse";
import { createProseBlocksState, splitProseBlocks } from "./markdownBlocks";
import { MessagePartsContext } from "./MessagePartsContext";

function setupDom() {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const window = new Window({ url: "http://localhost/" });
  for (const key of ["window", "document", "navigator", "HTMLElement", "SVGElement", "Element", "Node"] as const) {
    const value = key === "window" ? window : key === "document" ? window.document : key === "navigator" ? window.navigator : window[key];
    Object.defineProperty(globalThis, key, { value, configurable: true });
  }
  window.matchMedia = () => ({
    matches: false,
    media: "",
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  });
}

async function mount(node: React.ReactElement) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(node));
  return {
    host,
    render: (next: React.ReactElement) => act(async () => root.render(next)),
    unmount: async () => {
      await act(async () => root.unmount());
      host.remove();
    },
  };
}

test("a remounted transcript renders the same markdown from the render cache", async () => {
  setupDom();
  const text = "# Title\n\nSome **bold** text with `code` and a [link](https://example.com).\n\n- one\n- two";
  const semanticContent = (host: HTMLElement) => ({
    text: host.textContent,
    headings: [...host.querySelectorAll("h1, h2, h3, h4, h5, h6")].map((node) => node.textContent),
    emphasis: [...host.querySelectorAll("strong, em")].map((node) => node.textContent),
    code: [...host.querySelectorAll("code")].map((node) => node.textContent),
    links: [...host.querySelectorAll("a")].map((node) => [node.textContent, node.getAttribute("href")]),
    listItems: [...host.querySelectorAll("li")].map((node) => node.textContent),
  });
  const first = await mount(<RichMarkdown text={text} />);
  const firstContent = semanticContent(first.host);
  assert.deepEqual(firstContent.emphasis, ["bold"]);
  await first.unmount();

  const second = await mount(<RichMarkdown text={text} />);
  assert.deepEqual(semanticContent(second.host), firstContent);
  await second.unmount();
});

test("streaming content remains readable across font scale changes", async () => {
  setupDom();
  const view = await mount(<RichMarkdown text="# Head" fontScale={0} />);
  const heading = view.host.querySelector("h1");
  assert.equal(heading?.textContent, "Head");
  await view.render(<RichMarkdown text="# Head" fontScale={3} />);
  assert.equal(view.host.querySelector("h1")?.textContent, "Head");

  await view.render(<RichMarkdown text={"# Head\n\npartial"} fontScale={3} />);
  assert.match(view.host.textContent ?? "", /partial/);
  await view.render(<RichMarkdown text={"# Head\n\npartial **answer**"} fontScale={3} />);
  assert.equal(view.host.querySelector("strong")?.textContent, "answer");
  await view.unmount();
});

test("streamed deltas reconcile the existing markdown DOM instead of remounting it", async () => {
  setupDom();
  const head = "# Stream head\n\nFirst paragraph.\n\n```ts\nconst streamed = 1;\n```\n\n";
  const view = await mount(<RichMarkdown text={`${head}partial`} />);
  const heading = view.host.querySelector("h1");
  const paragraph = view.host.querySelector("p");
  const code = view.host.querySelector("pre, code");
  await view.render(<RichMarkdown text={`${head}partial answer with **more**`} />);
  assert.ok(view.host.querySelector("h1") === heading, "heading element was remounted");
  assert.ok(view.host.querySelector("p") === paragraph, "paragraph element was remounted");
  assert.ok(view.host.querySelector("pre, code") === code, "code element was remounted");
  assert.equal(view.host.querySelector("strong")?.textContent, "more");
  await view.unmount();
});

test("rendering never mutates the shared parsed syntax tree", async () => {
  setupDom();
  const deepFreeze = (value: unknown): void => {
    if (!value || typeof value !== "object" || Object.isFrozen(value)) return;
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  };
  const text = "Visit frozen-example.com today.\n\n- `inline` item\n\n```js\nconst frozen = true;\n```\n\n| A | B |\n| - | - |\n| see docs.example.org | 2 |";
  deepFreeze(parsedMarkdown(text));
  const view = await mount(<RichMarkdown text={text} />);
  assert.equal(view.host.querySelector("a[href='https://frozen-example.com']")?.textContent, "frozen-example.com");
  assert.match(view.host.textContent ?? "", /const frozen = true;/);
  assert.equal(view.host.querySelectorAll("td a").length, 1);
  await view.unmount();
});

test("streamed chunks do not re-render completed blocks even with changing source and inline planLinks", async () => {
  setupDom();
  const prefix = [
    "# Overview",
    "",
    "Completed intro paragraph.",
    "",
    "```tsx",
    "export function Card<T>({ items }: Props<T>) {",
    "  return <div className=\"card\">{items.length}</div>;",
    "}",
    "```",
    "",
    "- First completed item",
    "- Second completed item",
    "",
    "",
  ].join("\n");

  const rendersByPart = new Map<string, number>();
  const selected = (id: string) => {
    rendersByPart.set(id, (rendersByPart.get(id) ?? 0) + 1);
    return false;
  };
  const onOpenPlan = () => {};
  const resolvePlanRef = () => undefined;

  const initial = `${prefix}Streaming tail start`;
  const view = await mount(
    <MessagePartsContext.Provider value={{ id: "msg-1", source: initial, selecting: true, selected }}>
      <RichMarkdown text={initial} streaming sourceIdentity="msg-1" planLinks={{ onOpenPlan, resolvePlanRef }} />
    </MessagePartsContext.Provider>,
  );

  const completedIds = [...rendersByPart.keys()].slice(0, -1);
  assert.ok(completedIds.length >= 3, `expected >= 3 completed blocks, got ${completedIds.length}`);
  const baselineCounts = new Map(completedIds.map((id) => [id, rendersByPart.get(id)!]));

  let current = initial;
  for (let i = 0; i < 12; i++) {
    current += ` chunk-${i}`;
    await view.render(
      <MessagePartsContext.Provider value={{ id: "msg-1", source: current, selecting: true, selected }}>
        <RichMarkdown text={current} streaming sourceIdentity="msg-1" planLinks={{ onOpenPlan, resolvePlanRef }} />
      </MessagePartsContext.Provider>,
    );
  }

  for (const id of completedIds) {
    assert.equal(rendersByPart.get(id), baselineCounts.get(id), `completed block ${id} re-rendered during streaming`);
  }
  const tailId = [...rendersByPart.keys()].at(-1)!;
  assert.ok((rendersByPart.get(tailId) ?? 0) >= 13, "active tail block should render each streamed chunk");
  assert.match(view.host.textContent ?? "", /chunk-11/);
  await view.unmount();
});

test("splitProseBlocks preserves block splitting with JSX/generic code fences and falls back for ref defs", () => {
  const jsxDoc = [
    "Intro paragraph.",
    "",
    "```tsx",
    "const x: Array<Foo> = [];",
    "return <section><span>hi</span></section>;",
    "```",
    "",
    "Trailing paragraph.",
  ].join("\n");
  const state = createProseBlocksState();
  const blocks = splitProseBlocks({
    renderedText: jsxDoc,
    hasEdits: false,
    sourceOffset: 0,
    partIdPrefix: null,
    fences: [],
    state,
  });
  assert.ok(blocks && blocks.length === 3, "code fence tags must not disable block splitting");
  assert.equal(blocks[1].hasRawHtml, false, "fenced JSX is code, not raw HTML");

  const refDoc = `${jsxDoc}\n\nSee [docs][ref].\n\n[ref]: https://example.com\n`;
  const refBlocks = splitProseBlocks({
    renderedText: refDoc,
    hasEdits: false,
    sourceOffset: 0,
    partIdPrefix: null,
    fences: [],
    state,
  });
  assert.equal(refBlocks, null, "reference definitions must fall back to whole-document rendering");
});
