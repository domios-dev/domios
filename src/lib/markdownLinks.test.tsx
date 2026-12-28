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
import { installExternalLinkHandler } from "./externalLinkHandler";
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

  // 1. Command links stay in the subject; output links appear in the opened row.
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
  const collapsedCommandLink = host.querySelector('[data-testid="toolcard-summary"] a[href="https://example.com/cmd-out"]') as HTMLAnchorElement | null;
  expect(collapsedCommandLink).not.toBeNull();
  expect(collapsedCommandLink!.closest("button")).toBeNull();
  await activate(collapsedCommandLink!);
  expect(open).toHaveBeenCalledExactlyOnceWith("https://example.com/cmd-out");
  // Clicking the link must not expand the card; clicking the toggle button expands it.
  expect(host.querySelector('[data-testid="toolcard-result"]')).toBeNull();
  const commandToggle = host.querySelector<HTMLButtonElement>('button[aria-label="Show full command"]');
  expect(commandToggle).not.toBeNull();
  await act(async () => commandToggle!.click());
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
        id: "qa-web",
        type: "tool_call" as const,
        content: "",
        toolName: "web.run",
        toolKind: "web" as const,
        toolStatus: "completed" as const,
        toolRichResult: { kind: "web" as const, query: "Reference page", url: "https://example.com/web-result" },
      },
      "https://example.com/web-result",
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
    expect(link!.closest("button"), msg.id).toBeNull();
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
  const agentToggle = host.querySelector<HTMLElement>('[data-testid="chat-agent-activity"] summary[aria-expanded="false"]');
  expect(agentToggle).not.toBeNull();
  await act(async () => agentToggle!.click());
  const agentLink = host.querySelector('[data-testid="chat-agent-result"] a[href="https://example.com/subagent-out"]') as HTMLAnchorElement | null;
  expect(agentLink).not.toBeNull();
  open.mockClear();
  await activate(agentLink!);
  expect(open).toHaveBeenCalledExactlyOnceWith("https://example.com/subagent-out");
});

it("handles top-level external anchors once without double-opening MarkdownLink or breaking downloads", async () => {
  const open = vi.fn(async () => {});
  configureMarkdownLinkOpener(open);
  const dispose = installExternalLinkHandler(open, document);
  try {
    await render(
      <div>
        <a id="raw-ext" href="https://youtube.com/watch?v=abc" target="_blank" rel="noopener noreferrer">YouTube</a>
        <a id="raw-mail" href="mailto:owner@example.com">Mail</a>
        <a id="dl" href="data:image/png;base64,AA==" download="pic.png">Save</a>
        <MarkdownLink id="md-link" href="https://example.com/md">Markdown</MarkdownLink>
      </div>,
    );
    const trustedClick = async (el: HTMLElement, button = 0) => {
      const ev = new MouseEvent(button === 1 ? "auxclick" : "click", { bubbles: true, cancelable: true, button });
      Object.defineProperty(ev, "isTrusted", { value: true });
      await act(async () => { el.dispatchEvent(ev); });
      return ev;
    };

    const rawEv = await trustedClick(host.querySelector("#raw-ext")!);
    expect(rawEv.defaultPrevented).toBe(true);
    expect(open).toHaveBeenCalledExactlyOnceWith("https://youtube.com/watch?v=abc");

    open.mockClear();
    const midEv = await trustedClick(host.querySelector("#raw-ext")!, 1);
    expect(midEv.defaultPrevented).toBe(true);
    expect(open).toHaveBeenCalledExactlyOnceWith("https://youtube.com/watch?v=abc");

    open.mockClear();
    const mailEv = await trustedClick(host.querySelector("#raw-mail")!);
    expect(mailEv.defaultPrevented).toBe(true);
    expect(open).toHaveBeenCalledExactlyOnceWith("mailto:owner@example.com");

    // MarkdownLink already handles and prevents default -> document handler must not double-open.
    open.mockClear();
    const mdEv = await trustedClick(host.querySelector("#md-link")!);
    expect(mdEv.defaultPrevented).toBe(true);
    expect(open).toHaveBeenCalledExactlyOnceWith("https://example.com/md");

    // Download anchor stays untouched.
    open.mockClear();
    const dlEv = await trustedClick(host.querySelector("#dl")!);
    expect(dlEv.defaultPrevented).toBe(false);
    expect(open).not.toHaveBeenCalled();

    // Untrusted synthetic click (e.g. web mailto anchor click) never triggers handler.
    open.mockClear();
    const untrusted = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
    await act(async () => { host.querySelector("#raw-mail")!.dispatchEvent(untrusted); });
    expect(untrusted.defaultPrevented).toBe(false);
    expect(open).not.toHaveBeenCalled();
  } finally {
    dispose();
  }
});

it("opens trusted external links in HtmlPreviewBlock srcdoc via window.open synchronously", async () => {
  const { Window } = await import("happy-dom");
  const { buildHtmlPreviewDocument } = await import("@codeterm/chat-ui");
  const theme = { bg: "#000", fg: "#fff", accent: "#08f", muted: "#888", border: "#333" };

  for (const isDesktop of [false, true]) {
    const doc = buildHtmlPreviewDocument(
      '<a id="ext" href="https://example.com/card" target="_blank" rel="noopener noreferrer">Card</a>'
      + '<a id="mail" href="mailto:owner@example.com" target="_blank">Mail</a>'
      + '<a id="custom" href="https://example.com/custom">Custom</a>'
      + '<a id="js" href="javascript:alert(1)">Bad</a>',
      theme,
      "",
      undefined,
      isDesktop,
    );
    const win = new Window({
      url: "about:srcdoc",
      settings: { navigation: { disableMainFrameNavigation: true, disableChildFrameNavigation: true, disableChildPageNavigation: true } },
    });
    const opened: Array<[string, string | undefined, string | undefined]> = [];
    win.open = ((url?: string | URL, target?: string, features?: string) => {
      opened.push([String(url ?? ""), target, features]);
      return null;
    }) as typeof win.open;
    win.document.write(doc);
    win.document.close();
    for (const script of Array.from(win.document.querySelectorAll("script"))) {
      if (script.textContent) win.eval(script.textContent);
    }
    try {
      const trusted = (el: NonNullable<ReturnType<typeof win.document.getElementById>>, type: "click" | "auxclick" = "click", button = type === "auxclick" ? 1 : 0) => {
        const ev = new win.MouseEvent(type, { bubbles: true, cancelable: true, button });
        Object.defineProperty(ev, "isTrusted", { value: true });
        el.dispatchEvent(ev);
        return ev;
      };
      const ext = win.document.getElementById("ext")!;
      expect(trusted(ext).defaultPrevented).toBe(true);
      expect(opened).toEqual([["https://example.com/card", "_blank", "noopener,noreferrer"]]);

      opened.length = 0;
      expect(trusted(ext, "auxclick", 1).defaultPrevented).toBe(true);
      expect(opened).toEqual([["https://example.com/card", "_blank", "noopener,noreferrer"]]);

      // Card's own preventDefault wins.
      opened.length = 0;
      const custom = win.document.getElementById("custom")!;
      custom.addEventListener("click", (ev) => ev.preventDefault());
      expect(trusted(custom).defaultPrevented).toBe(true);
      expect(opened).toEqual([]);

      // mailto: removes target on web without window.open, uses window.open on desktop.
      opened.length = 0;
      const mail = win.document.getElementById("mail")!;
      const mailEv = trusted(mail);
      if (isDesktop) {
        expect(mailEv.defaultPrevented).toBe(true);
        expect(opened).toEqual([["mailto:owner@example.com", "_blank", "noopener,noreferrer"]]);
      } else {
        expect(mailEv.defaultPrevented).toBe(false);
        expect(mail.getAttribute("target")).toBeNull();
        expect(opened.some(([, target]) => target === "_blank")).toBe(false);
      }

      // javascript: stays dead.
      opened.length = 0;
      expect(trusted(win.document.getElementById("js")!).defaultPrevented).toBe(true);
      expect(opened).toEqual([]);
    } finally {
      await win.happyDOM.close();
    }
  }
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
