import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import {
  configureHtmlFileLoader,
  configureMarkdownLinkOpener,
  configureMarkdownLocalFileOpener,
  LocalArtifactScope,
  MarkdownLink,
  MessageBubble,
  openMarkdownLink,
  RichMarkdown,
} from "@codeterm/chat-ui";
import { PlainOutput } from "../../packages/chat-ui/src/MarkdownBody";
import { CanvasPreview } from "../../packages/chat-ui/src/blocks/CanvasPreview";
import { MarkdownDescription } from "../components/Extensions/MarkdownDescription";

const native = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: native.invoke }));
import { createNativeBridge } from "./nativeBridge";
import { neighborNotificationTarget } from "./notificationActions";
import { takeNeighborFocus } from "../components/Neighbors/neighborFocus";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | undefined;
let host: HTMLDivElement;

async function render(view: React.ReactNode) {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(view));
}

async function activate(link: HTMLAnchorElement, button = 0) {
  const event = new MouseEvent(button === 1 ? "auxclick" : "click", { bubbles: true, cancelable: true, button });
  await act(async () => { link.dispatchEvent(event); });
  expect(event.defaultPrevented).toBe(true);
}

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  host?.remove();
  configureMarkdownLinkOpener(null);
  configureMarkdownLocalFileOpener(null);
  configureHtmlFileLoader(null);
  vi.restoreAllMocks();
  native.invoke.mockReset();
});

it.each(["http://example.test/run?a=1&b=2", "https://example.test/run?a=1&b=2"])("opens markdown links through the native command: %s", async (url) => {
  const bridge = createNativeBridge(true);
  configureMarkdownLinkOpener((href) => bridge.openUrl(href));
  const browser = vi.spyOn(window, "open");
  await render(<RichMarkdown text={`[run](${url})`} />);
  await activate(host.querySelector("a")!);
  expect(native.invoke).toHaveBeenCalledExactlyOnceWith("open_url", { url });
  expect(browser).not.toHaveBeenCalled();
});

it.each(["chat", "extensions"])("opens %s markdown in a safe new browser tab", async (surface) => {
  const url = "https://example.test/report#result";
  const bridge = createNativeBridge(false);
  configureMarkdownLinkOpener((href) => bridge.openUrl(href));
  const browser = vi.spyOn(window, "open").mockReturnValue(null);
  const markdown = `[report](${url})`;
  await render(surface === "chat" ? <RichMarkdown text={markdown} /> : <MarkdownDescription markdown={markdown} />);
  const link = host.querySelector("a")!;
  expect(link.target).toBe("_blank");
  expect(link.rel).toBe("noopener noreferrer");
  await activate(link);
  expect(browser).toHaveBeenCalledExactlyOnceWith(url, "_blank", "noopener,noreferrer");
  expect(native.invoke).not.toHaveBeenCalled();
});

it.each([
  ["C:/Users/Owner/snake.html", "file:///C:/Users/Owner/snake.html"],
  ["/home/owner/snake.html", "file:///home/owner/snake.html"],
  ["file:///C:/Users/Owner/snake.html", "file:///C:/Users/Owner/snake.html"],
])("opens an owner chat file link directly: %s", async (href, url) => {
  const bridge = createNativeBridge(true);
  configureMarkdownLinkOpener((target) => bridge.openUrl(target));
  await render(<RichMarkdown text={`[snake](${href})`} />);
  await activate(host.querySelector("a")!);
  expect(native.invoke).toHaveBeenCalledExactlyOnceWith("open_url", { url });
});

it("supports middle clicks and keeps opener failures from navigating the app", async () => {
  const open = vi.fn().mockRejectedValue(new Error("Unavailable"));
  configureMarkdownLinkOpener(open);
  await render(<RichMarkdown text="[run](https://example.test/run)" />);
  await activate(host.querySelector("a")!, 1);
  expect(open).toHaveBeenCalledExactlyOnceWith("https://example.test/run");
});

it.each(["javascript:alert(1)", "data:text/html,hello", "vbscript:bad", "file:///tmp/report", "//example.test/path", "/relative"])("refuses implicit navigation and unsafe schemes: %s", async (href) => {
  const open = vi.fn();
  const browser = vi.spyOn(window, "open");
  configureMarkdownLinkOpener(open);
  await expect(openMarkdownLink(href)).rejects.toThrow();
  await render(<MarkdownLink href={href}>link</MarkdownLink>);
  await activate(host.querySelector("a")!);
  expect(open).not.toHaveBeenCalled();
  expect(browser).not.toHaveBeenCalled();
});

it.each([
  ["[mail](mailto:owner@example.com)", "mailto:owner@example.com"],
  ["[call](tel:+15551234567)", "tel:+15551234567"],
  ["[site](example.com/docs)", "https://example.com/docs"],
  ["www.example.com/www-link", "https://www.example.com/www-link"],
])("opens mailto, tel, scheme-less domains, and www links as https: %s", async (markdown, expectedUrl) => {
  const bridge = createNativeBridge(true);
  configureMarkdownLinkOpener((href) => bridge.openUrl(href));
  await render(<RichMarkdown text={markdown} />);
  const link = host.querySelector("a")!;
  expect(link.getAttribute("href")).toBe(expectedUrl);
  await activate(link);
  expect(native.invoke).toHaveBeenCalledExactlyOnceWith("open_url", { url: expectedUrl });
});

it.each(["mailto:owner@example.com", "tel:+15551234567"])("opens %s on web via anchor click without a blank popup", async (url) => {
  const bridge = createNativeBridge(false);
  configureMarkdownLinkOpener((href) => bridge.openUrl(href));
  const browser = vi.spyOn(window, "open");
  const clicked: string[] = [];
  const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
    clicked.push(this.getAttribute("href") ?? "");
  });
  await render(<MarkdownLink href={url}>open</MarkdownLink>);
  await activate(host.querySelector("a")!);
  expect(clicked).toEqual([url]);
  expect(browser).not.toHaveBeenCalled();
  clickSpy.mockRestore();
});

it("routes local file links to the Domios file viewer on web or mesh tabs", async () => {
  const openExternal = vi.fn(async () => {});
  const openViewer = vi.fn(() => true);
  configureMarkdownLinkOpener(openExternal);
  configureMarkdownLocalFileOpener(openViewer);
  await render(
    <LocalArtifactScope tabId="mesh:remote-peer/tab-1">
      <RichMarkdown text="[notes](/work/notes.md)" />
    </LocalArtifactScope>,
  );
  await activate(host.querySelector("a")!);
  expect(openViewer).toHaveBeenCalledExactlyOnceWith("/work/notes.md", "mesh:remote-peer/tab-1");
  expect(openExternal).not.toHaveBeenCalled();
});

it("makes http(s), www, and mailto links clickable in user messages without Markdown formatting", async () => {
  const open = vi.fn(async () => {});
  configureMarkdownLinkOpener(open);
  const content = "Check **raw** https://example.com/a, www.example.com/b and mailto:owner@example.com";
  await render(<MessageBubble message={{ id: "u1", type: "user", content }} />);
  expect(host.querySelector("strong")).toBeNull();
  expect(host.textContent).toContain("**raw**");
  const links = Array.from(host.querySelectorAll("a"));
  expect(links.map((a) => [a.textContent, a.getAttribute("href")])).toEqual([
    ["https://example.com/a", "https://example.com/a"],
    ["www.example.com/b", "https://www.example.com/b"],
    ["mailto:owner@example.com", "mailto:owner@example.com"],
  ]);
  await activate(links[1]);
  expect(open).toHaveBeenCalledExactlyOnceWith("https://www.example.com/b");
});

it("makes links clickable in command output and inline canvas notes without stealing clicks beside the link", async () => {
  const open = vi.fn(async () => {});
  configureMarkdownLinkOpener(open);
  await render(<PlainOutput text="Visit https://example.com/out or www.example.com/docs." />);
  const outLinks = Array.from(host.querySelectorAll("a"));
  expect(outLinks.map((a) => a.getAttribute("href"))).toEqual([
    "https://example.com/out",
    "https://www.example.com/docs",
  ]);
  await activate(outLinks[0]);
  expect(open).toHaveBeenCalledWith("https://example.com/out");
  await act(async () => root?.unmount());
  root = undefined;
  host.remove();

  open.mockClear();
  const onOpenCanvas = vi.fn();
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
    width: 400, height: 240, top: 0, left: 0, right: 400, bottom: 240, x: 0, y: 0, toJSON: () => {},
  });
  const priorClientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth");
  Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 400 });
  try {
    await render(
      <CanvasPreview
        canvas={{
          title: "Board",
          revision: 1,
          views: [],
          regions: [],
          items: [{ id: "n1", kind: "note", x: 0, y: 0, w: 220, h: 120, markdown: "See [doc](https://example.com/canvas-note)" }],
        }}
        onOpen={onOpenCanvas}
      />,
    );
    const noteLink = host.querySelector("a[href='https://example.com/canvas-note']") as HTMLAnchorElement;
    expect(noteLink).not.toBeNull();
    await activate(noteLink);
    expect(open).toHaveBeenCalledExactlyOnceWith("https://example.com/canvas-note");
    expect(onOpenCanvas).not.toHaveBeenCalled();

    const previewButton = host.querySelector("[role='button']") as HTMLElement;
    await act(async () => { previewButton.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    expect(onOpenCanvas).toHaveBeenCalledOnce();
  } finally {
    if (priorClientWidth) Object.defineProperty(HTMLElement.prototype, "clientWidth", priorClientWidth);
    else Reflect.deleteProperty(HTMLElement.prototype, "clientWidth");
  }
});

it("keeps links openable in ds-html cards and ds-page local files", async () => {
  configureHtmlFileLoader(async () => '<a href="https://example.com/page-link">Page</a><a href="javascript:alert(1)">Bad</a>');
  await render(
    <RichMarkdown
      text={`<ds-html><a href="https://example.com/card-link">Card</a></ds-html>\n\n<ds-page src="/tmp/demo.html" />`}
    />,
  );
  await act(async () => { await Promise.resolve(); });
  const frames = Array.from(host.querySelectorAll("iframe[data-testid='chat-html-preview-frame']"));
  expect(frames).toHaveLength(2);
  for (const frame of frames) {
    expect(frame.getAttribute("sandbox")).toBe("allow-scripts allow-popups allow-popups-to-escape-sandbox");
  }
  const pageSrcdoc = frames[1].getAttribute("srcdoc") ?? "";
  expect(pageSrcdoc).toContain('href="https://example.com/page-link"');
  expect(pageSrcdoc).toContain('target="_blank"');
  expect(pageSrcdoc).not.toContain("javascript:");
});

it("makes URLs clickable on real Bash, Read, Fetch, Web, MCP, and Sub-agent chat rows", async () => {
  const open = vi.fn(async () => {});
  configureMarkdownLinkOpener(open);

  // 1. Exact Bash tool_call row (collapsed result tail + expanded output + failed tail view).
  const bashMsg = {
    id: "qa-t-1",
    type: "tool_call" as const,
    content: "Echo link in command output",
    toolName: "Bash",
    toolKind: "command" as const,
    toolInput: { command: "echo https://example.com/cmd-out" },
    toolStatus: "completed" as const,
    toolResult: "Command result link: https://example.com/cmd-out\n",
  };
  await render(<MessageBubble message={bashMsg} />);
  const collapsedTailLink = host.querySelector('[data-testid="toolcard-result-tail"] a[href="https://example.com/cmd-out"]') as HTMLAnchorElement | null;
  expect(collapsedTailLink).not.toBeNull();
  expect(collapsedTailLink!.closest("button")).toBeNull();
  await activate(collapsedTailLink!);
  expect(open).toHaveBeenCalledWith("https://example.com/cmd-out");
  // Clicking the link must not expand the card; clicking the toggle button expands it.
  expect(host.querySelector('[data-testid="toolcard-result"]')).toBeNull();
  await act(async () => { (host.querySelector('button[aria-expanded="false"]') as HTMLButtonElement).click(); });
  const expandedResultLink = host.querySelector('[data-testid="toolcard-result"] a[href="https://example.com/cmd-out"]') as HTMLAnchorElement | null;
  expect(expandedResultLink).not.toBeNull();
  open.mockClear();
  await activate(expandedResultLink!);
  expect(open).toHaveBeenCalledExactlyOnceWith("https://example.com/cmd-out");
  await act(async () => root?.unmount()); root = undefined; host.remove();

  // Failed multi-line Bash output (TailFocusedOutput).
  const failedLines = `${Array.from({ length: 20 }, (_, i) => `step ${i + 1}`).join("\n")}\nSee https://example.com/fail-tail`;
  await render(
    <MessageBubble
      message={{
        id: "qa-t-fail",
        type: "tool_call",
        content: "",
        toolName: "Bash",
        toolKind: "command",
        toolInput: { command: "npm test" },
        toolStatus: "failed",
        toolError: true,
        toolExitCode: 1,
        toolResult: failedLines,
      }}
    />,
  );
  await act(async () => { (host.querySelector('button[aria-expanded="false"]') as HTMLButtonElement).click(); });
  const failTailLink = host.querySelector('[data-testid="toolcard-result"] a[href="https://example.com/fail-tail"]') as HTMLAnchorElement | null;
  expect(failTailLink).not.toBeNull();
  open.mockClear();
  await activate(failTailLink!);
  expect(open).toHaveBeenCalledExactlyOnceWith("https://example.com/fail-tail");
  await act(async () => root?.unmount()); root = undefined; host.remove();

  // 2. Read, WebFetch, MCP generic, and Rich web result rows.
  for (const [msg, expectedUrl] of [
    [
      {
        id: "qa-read",
        type: "tool_call" as const,
        content: "",
        toolName: "Read",
        toolKind: "read" as const,
        toolInput: { file_path: "/work/README.md" },
        toolStatus: "completed" as const,
        toolResult: "Docs at https://example.com/read-url",
      },
      "https://example.com/read-url",
    ],
    [
      {
        id: "qa-fetch",
        type: "tool_call" as const,
        content: "",
        toolName: "WebFetch",
        toolKind: "fetch" as const,
        toolInput: { url: "https://example.com/fetched-page" },
        toolStatus: "completed" as const,
        toolResult: "Fetched https://example.com/fetched-body",
      },
      "https://example.com/fetched-body",
    ],
    [
      {
        id: "qa-mcp",
        type: "tool_call" as const,
        content: "",
        toolName: "mcp__docs__lookup",
        toolKind: "generic" as const,
        toolInput: { query: "https://example.com/mcp-input" },
        toolStatus: "completed" as const,
        toolResult: '{"url":"https://example.com/mcp-result"}',
      },
      "https://example.com/mcp-result",
    ],
  ] as const) {
    await render(<MessageBubble message={msg} />);
    await act(async () => { (host.querySelector('button[aria-expanded="false"]') as HTMLButtonElement).click(); });
    const link = host.querySelector(`a[href="${expectedUrl}"]`) as HTMLAnchorElement | null;
    expect(link, msg.id).not.toBeNull();
    open.mockClear();
    await activate(link!);
    expect(open).toHaveBeenCalledExactlyOnceWith(expectedUrl);
    await act(async () => root?.unmount()); root = undefined; host.remove();
  }

  // 3. Sub-agent output row (AgentActivityCard via MessageBubble item).
  const agentMsg = { id: "qa-agent", type: "tool_call" as const, content: "", toolName: "Agent", toolStatus: "completed" as const };
  await render(
    <MessageBubble
      message={agentMsg}
      item={{
        kind: "tool",
        event: {
          id: "qa-agent",
          phase: "result",
          status: "success",
          kind: "task",
          summary: "Research",
          message: agentMsg,
          agents: {
            agents: [{
              key: "a1",
              name: "Researcher",
              depth: 0,
              state: "completed",
              result: "Report ready at https://example.com/subagent-out",
              actions: [],
            }],
            messages: [],
          },
        },
      }}
    />,
  );
  await act(async () => { (host.querySelector('button[aria-expanded="false"]') as HTMLButtonElement).click(); });
  const agentLink = host.querySelector('[data-testid="chat-agent-result"] a[href="https://example.com/subagent-out"]') as HTMLAnchorElement | null;
  expect(agentLink).not.toBeNull();
  open.mockClear();
  await activate(agentLink!);
  expect(open).toHaveBeenCalledExactlyOnceWith("https://example.com/subagent-out");
});

it("preserves explicit link handlers", async () => {
  const open = vi.fn();
  const explicit = vi.fn((event: React.MouseEvent<HTMLAnchorElement>) => event.preventDefault());
  configureMarkdownLinkOpener(open);
  await render(<MarkdownLink href="file:///tmp/report" onClick={explicit}>report</MarkdownLink>);
  await activate(host.querySelector("a")!);
  expect(explicit).toHaveBeenCalledOnce();
  expect(open).not.toHaveBeenCalled();
});

it.each([true, false])("opens General's Neighbor section replies inside the app (native=%s)", async (isNative) => {
  const bridge = createNativeBridge(isNative);
  configureMarkdownLinkOpener((href) => bridge.openUrl(href), (href) => neighborNotificationTarget(href) !== null);
  const browser = vi.spyOn(window, "open");
  const id = (isNative ? "c" : "d").repeat(64);
  for (const section of ["permissions", "concierge"] as const) {
    const url = `domios://neighbor/${id}/${section}`;
    await render(<RichMarkdown text={`[Review friend](${url})`} />);
    const link = host.querySelector("a")!;
    expect(link.getAttribute("href")).toBe(url);
    await activate(link);
    expect(takeNeighborFocus()).toEqual({ id, section });
    await act(async () => root?.unmount());
    root = undefined;
    host.remove();
  }
  await expect(openMarkdownLink(`domios://neighbor/${id}/settings`)).rejects.toThrow();
  expect(native.invoke).not.toHaveBeenCalled();
  expect(browser).not.toHaveBeenCalled();
});

it.each([false, true])("keeps unsafe links in friend messages inert (interactivePreviews=%s)", async (interactivePreviews) => {
  const bridge = createNativeBridge(true);
  configureMarkdownLinkOpener((href) => bridge.openUrl(href), (href) => neighborNotificationTarget(href) !== null);
  const browser = vi.spyOn(window, "open");
  const urls = [
    "javascript:unsafe",
    "file:///private/report",
    "domios://settings",
    `domios://neighbor/${"e".repeat(64)}/settings`,
    `domios://neighbor/${"E".repeat(64)}/permissions`,
    `domios://neighbor/${"e".repeat(64)}/permissions?grant=true`,
  ];
  const text = urls.flatMap((url, index) => [
    `[friend link ${index}](${url})`,
    `<a href="${url}">friend HTML link ${index}</a>`,
  ]).join("\n\n");
  await render(<RichMarkdown text={text} localArtifacts={false} interactivePreviews={interactivePreviews} />);
  const links = Array.from(host.querySelectorAll("a"));
  expect(links).toHaveLength(urls.length * 2);
  for (const link of links) {
    expect(link.getAttribute("href") || "").toBe("");
    await activate(link);
  }
  expect(takeNeighborFocus()).toBeNull();
  expect(native.invoke).not.toHaveBeenCalled();
  expect(browser).not.toHaveBeenCalled();
});
