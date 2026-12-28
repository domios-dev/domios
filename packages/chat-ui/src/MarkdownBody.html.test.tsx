// Run: npx tsx packages/chat-ui/src/MarkdownBody.html.test.tsx

import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Window } from "happy-dom";

type TestFn = () => void | Promise<void>;

const tests: Array<[string, TestFn]> = [];
function test(name: string, fn: TestFn) {
  tests.push([name, fn]);
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function setupDom() {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const window = new Window({ url: "http://localhost/" });
  Object.defineProperty(globalThis, "window", { value: window, configurable: true });
  Object.defineProperty(globalThis, "document", { value: window.document, configurable: true });
  Object.defineProperty(globalThis, "navigator", { value: window.navigator, configurable: true });
  Object.defineProperty(globalThis, "HTMLElement", { value: window.HTMLElement, configurable: true });
  Object.defineProperty(globalThis, "SVGElement", { value: window.SVGElement, configurable: true });
  Object.defineProperty(globalThis, "Element", { value: window.Element, configurable: true });
  Object.defineProperty(globalThis, "Node", { value: window.Node, configurable: true });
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
  return window;
}

async function render(ui: React.ReactElement): Promise<{ host: HTMLDivElement; root: Root }> {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(ui);
  });
  return { host, root };
}

const testWindow = setupDom();

const { RichMarkdown } = await import("./MarkdownBody");
const { sanitizeStyleValue, containsHtmlMarkup, normalizeMultilineHtmlBlocks } = await import("./htmlSanitize");
const { buildHtmlPreviewDocument, htmlPreviewIdentity, sanitizeLocalHtml } = await import("./HtmlPreviewBlock");
const { configureHtmlFileLoader } = await import("./htmlFileLoader");
const { configureLocalArtifactLoader } = await import("./localArtifactLoader");
const { parseLocalArtifactDirective } = await import("./LocalArtifactBlock");

test("directive paths render through markdown, user and linked message bodies", async () => {
  const { renderUserContent } = await import("./MarkdownBody");
  const { LinkedText } = await import("./codeterm/LinkedText");
  const { LocalArtifactScope } = await import("./LocalArtifactScope");
  const path = "/work/a_b_c [preview].png";
  const calls: Array<[string, string | undefined]> = [];
  configureLocalArtifactLoader(async (file, _kind, tab) => {
    calls.push([file, tab]);
    return { data: "data:image/png;base64,aGVsbG8=", media_type: "image/png" };
  });
  const source = `Lead
<ds-image src="${path}" />
Tail`;
  for (const body of [<RichMarkdown text={source} />, renderUserContent(source), <LinkedText text={`pl_abcdef\n${source}`} onOpenPlan={() => {}} />]) {
    const { host, root } = await render(<LocalArtifactScope tabId="owner">{body}</LocalArtifactScope>);
    assert(host.querySelector("img")?.getAttribute("src") === "data:image/png;base64,aGVsbG8=", "loaded image is visible");
    assert(host.textContent?.includes("Lead") && host.textContent?.includes("Tail"), "prose is preserved");
    await act(async () => root.unmount());
    host.remove();
  }
  assert(calls.length === 3 && calls.every(([file, tab]) => file === path && tab === "owner"), "all bodies preserve path and owning tab");
  configureLocalArtifactLoader(null);
});

function paragraphLines(host: HTMLElement): string[] {
  const visibleText = (node: Node): string => {
    if (node.nodeName === "BR") return "\n";
    if (node.nodeType === 3) return (node.textContent ?? "").replace(/\r\n?/g, "\n");
    return Array.from(node.childNodes, visibleText).join("");
  };
  return Array.from(host.querySelectorAll("p"), visibleText);
}

test("mixed soft and hard verse breaks each render one newline", async () => {
  for (const ending of ["\n", "\r\n"]) {
    for (const sourcePositions of [false, true]) {
      const source = ["first  ", "second", "third\\", "fourth", "", "fifth  ", "sixth"].join(ending);
      const { host, root } = await render(<RichMarkdown text={source} sourcePositions={sourcePositions} />);
      try {
        assert(JSON.stringify(paragraphLines(host)) === JSON.stringify([
          "first\nsecond\nthird\nfourth", "fifth\nsixth",
        ]), `hard breaks must not add a second visible newline; ending=${JSON.stringify(ending)} sourcePositions=${sourcePositions} actual=${JSON.stringify(paragraphLines(host))}`);
      } finally {
        await act(async () => root.unmount());
        host.remove();
      }
    }
  }
});

test("arbitrary delta splits preserve verse blocks through completion", async () => {
  for (const ending of ["\n", "\r\n"]) {
    const source = ["a  ", "b", "c\\", "d", "", "e  ", "f"].join(ending);
    const { host: whole, root: wholeRoot } = await render(<RichMarkdown text={source} />);
    const { host, root } = await render(<RichMarkdown text={""} />);
    try {
      for (let split = 0; split <= source.length; split += 1) {
        let accumulated = "";
        for (const delta of [source.slice(0, split), source.slice(split)]) {
          accumulated += delta;
          await act(async () => root.render(<RichMarkdown text={accumulated} />));
        }
        assert(JSON.stringify(paragraphLines(host)) === JSON.stringify(paragraphLines(whole)), `split ${split} changes visible verse lines`);
        await act(async () => root.render(<RichMarkdown text={source} />));
        assert(JSON.stringify(paragraphLines(host)) === JSON.stringify(paragraphLines(whole)), `completion changes visible verse lines after split ${split}`);
      }
      let accumulated = "";
      for (const delta of source) {
        accumulated += delta;
        await act(async () => root.render(<RichMarkdown text={accumulated} />));
      }
      assert(JSON.stringify(paragraphLines(host)) === JSON.stringify(paragraphLines(whole)), "one-character deltas change visible verse lines");
    } finally {
      await act(async () => { root.unmount(); wholeRoot.unmount(); });
      host.remove();
      whole.remove();
    }
  }
});

test("hard break cleanup also runs alongside inline HTML", async () => {
  const { host, root } = await render(<RichMarkdown text={"first <em>verse</em>  \nsecond\nthird"} />);
  try {
    assert(paragraphLines(host)[0] === "first verse\nsecond\nthird", "HTML path doubles a hard break");
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

test("containsHtmlMarkup gates on real tags, not comparisons", () => {
  assert(containsHtmlMarkup("press <kbd>Ctrl</kbd>"), "opening tag detected");
  assert(containsHtmlMarkup("</div>"), "closing tag detected");
  assert(!containsHtmlMarkup("a < b and c > d"), "bare comparison is not markup");
  assert(!containsHtmlMarkup("2 <3"), "numeric comparison is not markup");
});

test("sanitizeStyleValue keeps cosmetics and drops escape hatches", () => {
  assert(sanitizeStyleValue("color: red; font-weight: bold") === "color: red; font-weight: bold;", "cosmetic declarations survive");
  assert(sanitizeStyleValue("color: color-mix(in srgb, red 40%, blue)") === "color: color-mix(in srgb, red 40%, blue);", "color functions survive");
  assert(sanitizeStyleValue("position: fixed; top: 0") === null, "position and offsets are not allowlisted");
  assert(sanitizeStyleValue("background: url(https://evil.test/x.png)") === null, "url() is stripped");
  assert(sanitizeStyleValue("behavior: url(#x)") === null, "behavior is stripped");
  assert(sanitizeStyleValue("color: expression(alert(1))") === null, "expression() is stripped");
  assert(sanitizeStyleValue("transform: translate(0,-400px)") === null, "transform is not allowlisted");
});

test("sanitizeStyleValue resists comment and escape bypasses", () => {
  assert(sanitizeStyleValue("position/**/: fixed") === null, "comment between name and colon does not smuggle position");
  assert(sanitizeStyleValue("/*x*/color: red") === "color: red;", "leading comment does not break a legit declaration");
  assert(sanitizeStyleValue("\\70 osition: fixed") === null, "css escape in the property name is rejected");
  assert(sanitizeStyleValue("background: \\75 rl(//evil.test)") === null, "css escape in the value is rejected");
  assert(sanitizeStyleValue("color: red; z-index: 9999") === "color: red;", "unlisted property drops, listed one survives");
});

test("inline HTML renders as elements", async () => {
  const { host } = await render(<RichMarkdown text={"press <kbd>Ctrl</kbd> and <mark>read this</mark>"} />);
  assert(host.querySelector("kbd")?.textContent === "Ctrl", "kbd element rendered");
  assert(host.querySelector("mark")?.textContent === "read this", "mark element rendered");
});

test("details/summary renders as a disclosure", async () => {
  const { host } = await render(<RichMarkdown text={"<details><summary>More</summary><p>Hidden</p></details>"} />);
  assert(host.querySelector("details"), "details element rendered");
  assert(host.querySelector("summary")?.textContent === "More", "summary text rendered");
});

test("blank lines inside a multiline HTML visualization stay inside the HTML block", async () => {
  const text = [
    "Before the map",
    "",
    '<div style="display: flex">',
    "",
    '  <div style="padding: 12px">Root</div>',
    "",
    "  <div>",
    '    <div style="border: 1px solid green">Working</div>',
    "",
    '    <div style="border: 1px solid red">Failed</div>',
    "  </div>",
    "",
    "</div>",
  ].join("\n");
  const normalized = normalizeMultilineHtmlBlocks(text);
  assert(!normalized.slice(normalized.indexOf("<div")).includes("\n\n"), "blank lines inside the root HTML block are removed");
  const { host } = await render(<RichMarkdown text={text} />);
  assert(host.textContent?.includes("Before the map"), "markdown before the visualization survives");
  assert(host.textContent?.includes("Root"), "root node renders");
  assert(host.textContent?.includes("Working"), "working child renders");
  assert(host.textContent?.includes("Failed"), "failed child renders");
  assert(!host.querySelector("[data-testid='chat-plain-code-block']"), "nested HTML never becomes a markdown code block");
});

test("script tags and event handlers are stripped", async () => {
  const { host } = await render(
    <RichMarkdown text={"<div onclick=\"alert(1)\">hi</div><script>alert(2)</script><img src=x onerror=\"alert(3)\">"} />,
  );
  assert(!host.querySelector("script"), "script element must not render");
  const div = host.querySelector("div[onclick]");
  assert(!div, "inline event handler attribute must be stripped");
  assert(!host.innerHTML.includes("onerror"), "img onerror must be stripped");
  assert(host.textContent?.includes("hi"), "safe content still renders");
});

test("nested HTML cards render static inline SVG geometry", async () => {
  const fixture = [
    '<div style="display: flex; gap: 12px">',
    '  <div style="background: #20242c; padding: 12px; border-radius: 8px">',
    '    <svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">',
    '      <path d="M12 2v20M2 12h20"></path>',
    "    </svg>",
    "  </div>",
    "</div>",
  ].join("\n");
  const { host } = await render(<RichMarkdown text={fixture} />);
  const svg = host.querySelector("div > div > svg");
  const path = svg?.querySelector("path");
  assert(svg, "SVG survives inside the screenshot-shaped nested card");
  assert(path?.getAttribute("d") === "M12 2v20M2 12h20", "static path geometry survives sanitization");
  assert(svg.getAttribute("viewBox") === "0 0 24 24", "SVG viewport survives sanitization");
  assert(svg.getAttribute("stroke") === "currentColor", "safe local paint survives sanitization");
  assert(!svg.hasAttribute("xmlns"), "namespace declarations are not retained");
});

test("hostile SVG capabilities and external paint are stripped", async () => {
  const hostile = [
    '<svg viewBox="0 0 24 24" xmlns:xlink="http://www.w3.org/1999/xlink" onclick="steal()">',
    '  <script>steal()</script>',
    '  <foreignObject><div>foreign</div></foreignObject>',
    '  <animate attributeName="fill" values="red;blue"></animate>',
    '  <image href="https://evil.test/pixel.svg"></image>',
    '  <use xlink:href="https://evil.test/icons.svg#x"></use>',
    '  <path d="M2 2h20v20H2z" fill="url(https://evil.test/paint.svg#x)" stroke="javascript:steal()"></path>',
    "</svg>",
  ].join("\n");
  const { host } = await render(<RichMarkdown text={hostile} />);
  const svg = host.querySelector("svg");
  const path = svg?.querySelector("path");
  assert(svg && path, "safe static SVG shell and geometry remain visible");
  assert(!host.querySelector("script, foreignObject, animate, image, use"), "active, foreign, animated, and loading SVG tags are blocked");
  assert(!svg.hasAttribute("onclick") && !svg.hasAttribute("xmlns:xlink"), "handlers and unsafe namespaces are blocked");
  assert(!path.hasAttribute("fill") && !path.hasAttribute("stroke"), "URL and script-like paint values are blocked");
  assert(!host.innerHTML.includes("evil.test") && !host.innerHTML.includes("javascript:"), "external URLs do not survive");
});

test("iframe and object tags are stripped from inline HTML", async () => {
  const { host } = await render(<RichMarkdown text={"<iframe src=\"https://evil.test\"></iframe><object data=\"x\"></object>"} />);
  assert(!host.querySelector("iframe"), "inline iframe must not render");
  assert(!host.querySelector("object"), "inline object must not render");
});

test("dangerous inline style declarations are scrubbed but safe ones survive", async () => {
  const { host } = await render(
    <RichMarkdown text={"<span style=\"color: tomato; position: fixed; top: 0\">tinted</span>"} />,
  );
  const span = host.querySelector("span[style]");
  assert(span, "styled span rendered");
  const style = span!.getAttribute("style") ?? "";
  assert(/tomato/.test(style), "color survives");
  assert(!/position/.test(style), "position is scrubbed");
});

test("ds-html renders a locked-down sandboxed frame", async () => {
  const fencedSource = "<div>\n\n  <b>hello</b>\n</div>";
  const { host } = await render(<RichMarkdown text={`<ds-html>${fencedSource}</ds-html>`} />);
  const frame = host.querySelector("iframe[data-testid='chat-html-preview-frame']");
  assert(frame, "preview iframe rendered for an html fence");
  assert(frame!.getAttribute("sandbox") === "allow-scripts allow-popups allow-popups-to-escape-sandbox", "sandbox allows popups for external links while preserving opaque origin");
  const srcdoc = frame!.getAttribute("srcdoc") ?? "";
  assert(srcdoc.includes(fencedSource), "fence source and its blank lines are embedded verbatim");
  assert(srcdoc.includes("Content-Security-Policy"), "CSP meta is embedded");
});

test("ds-page loads and sanitizes its single local source", async () => {
  const path = "C:\\Users\\dev\\Desktop\\design-system.html";
  let reads = 0;
  configureHtmlFileLoader(async (requested) => {
    reads += 1;
    assert(requested === path, "loader receives the exact absolute path");
    return "<main class='p-4'>From file</main><script>steal()</script>";
  });
  const { host, root } = await render(<RichMarkdown text={`<ds-page src="${path}" />`} />);
  try {
    const frame = host.querySelector("iframe[data-testid='chat-html-preview-frame']");
    assert(frame, "file-backed preview iframe rendered");
    const srcdoc = frame.getAttribute("srcdoc") ?? "";
    assert(srcdoc.includes("From file"), "loaded file is the rendered source");
    assert(!srcdoc.includes("steal()"), "file scripts are removed before rendering");
    const filename = host.querySelector<HTMLElement>('[data-preview-header] [title]');
    assert(filename?.getAttribute("title") === path && filename.tabIndex === 0, "file provenance is available on hover and focus");
    assert(filename.textContent === "design-system.html", "the compact header shows the filename");
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Fullscreen"]')!.click());
    const reader = host.querySelector('[role="dialog"][aria-label="Fullscreen HTML page"]')!;
    assert(reader.textContent?.includes(path), "the reader retains the exact file provenance");
    assert(reads === 1, "opening the reader does not reload the file");
  } finally {
    await act(async () => root.unmount()); host.remove(); configureHtmlFileLoader(null);
  }
});

test("multi-image directives load each path in scope and render one gallery", async () => {
  const { LocalArtifactScope } = await import("./LocalArtifactScope");
  const reads: string[] = [];
  configureLocalArtifactLoader(async (path, kind, tabId) => {
    assert(kind === "image" && tabId === "gallery-owner", "gallery preserves image kind and owner scope");
    reads.push(path);
    return { data: "data:image/png;base64,AA==", media_type: "image/png" };
  });
  const { host, root } = await render(<LocalArtifactScope tabId="gallery-owner"><RichMarkdown text={"<ds-image sources=\"[&quot;/first image.png&quot;,&quot;/second.png&quot;]\" />"} /></LocalArtifactScope>);
  try {
    assert(reads.join("|") === "/first image.png|/second.png", "both exact paths reach the bounded loader");
    assert(host.querySelectorAll('[data-testid="chat-ds-image"]').length === 1, "one directive produces one gallery");
    assert(host.querySelectorAll('[data-testid="chat-ds-image"] img').length === 2, "both image thumbnails are delivered");
  } finally {
    await act(async () => root.unmount()); host.remove(); configureLocalArtifactLoader(null);
  }
});

test("a denied gallery image leaves the allowed image visible with an unavailable tile", async () => {
  configureLocalArtifactLoader(async path => {
    if (path === "/denied.png") throw new Error("Preview path is private");
    return { data: "data:image/png;base64,AA==", media_type: "image/png" };
  });
  const { host, root } = await render(<RichMarkdown text={"<ds-image sources=\"[&quot;/allowed.png&quot;,&quot;/denied.png&quot;]\" />"} />);
  try {
    assert(host.querySelectorAll("img").length === 1, "the allowed image remains visible");
    assert(host.querySelector('[aria-label="denied.png not available"]'), "the denied image has an explicit unavailable tile");
    assert(!host.querySelector('img[alt="denied.png"]'), "a denial never becomes an image request");
  } finally {
    await act(async () => root.unmount()); host.remove(); configureLocalArtifactLoader(null);
  }
});

test("standalone ds artifact directives render pages, images, and documents", async () => {
  const pagePath = "C:\\Users\\dev\\Desktop\\view.html";
  const imagePath = "C:\\Users\\dev\\Desktop\\preview.png";
  const documentPath = "C:\\Users\\dev\\Desktop\\notes.md";
  configureHtmlFileLoader(async (path) => {
    assert(path === pagePath, "ds-page uses the existing sandboxed page loader");
    return "<main>Page from file</main>";
  });
  configureLocalArtifactLoader(async (path, kind) => {
    if (kind === "image") {
      assert(path === imagePath, "ds-image preserves its absolute path");
      return { data: "data:image/png;base64,AA==", media_type: "image/png" };
    }
    assert(path === documentPath && kind === "document", "ds-document preserves kind and path");
    return {
      data: "# Document title\n\n![tracker](https://example.test/pixel.png)",
      media_type: "text/markdown",
    };
  });

  assert(parseLocalArtifactDirective(`<ds-page src="${pagePath}" />`)?.path === pagePath, "quoted ds-page parses");
  assert(parseLocalArtifactDirective(`@ct-image ${imagePath}`) === null, "old directive spelling is rejected");
  {
    const { host: consecutive } = await render(
      <RichMarkdown text={`<ds-page src="${pagePath}" />
<ds-image src="${imagePath}" />
<ds-document src="${documentPath}" />`} />,
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    assert(consecutive.querySelector("iframe")?.getAttribute("srcdoc")?.includes("Page from file"), "consecutive ds-page renders in the HTML sandbox");
    assert(consecutive.querySelector('[data-testid="chat-ds-image"]'), "consecutive ds-image renders an image block");
    assert(consecutive.querySelector('[data-testid="chat-ds-document"]'), "consecutive ds-document renders a document block");
  }
  const { host } = await render(
    <RichMarkdown text={`<ds-page src="${pagePath}" />

<ds-image src="${imagePath}" />

<ds-document src="${documentPath}" />`} />,
  );
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  assert(host.querySelector("iframe")?.getAttribute("srcdoc")?.includes("Page from file"), "ds-page renders in the HTML sandbox");
  assert(host.querySelector<HTMLImageElement>("[data-testid='chat-ds-image'] img")?.src.startsWith("data:image/png"), "ds-image renders bounded data");
  assert(host.querySelector("[data-testid='chat-ds-document'] h1")?.textContent === "Document title", "Markdown document renders as a document");
  assert(!host.querySelector("[data-testid='chat-ds-document'] img"), "document Markdown cannot fetch external images");
  assert(host.textContent?.includes("external image omitted"), "blocked document media is explicit");

  configureHtmlFileLoader(null);
  configureLocalArtifactLoader(null);
});

test("local embeds retain DOM and scroll across focus, visibility, and identical transcript resync", async () => {
  let pageReads = 0;
  let artifactReads = 0;
  configureHtmlFileLoader(async () => {
    pageReads += 1;
    return "<main>Original page</main>";
  });
  configureLocalArtifactLoader(async (_path, kind) => {
    artifactReads += 1;
    return kind === "image"
      ? { data: "data:image/png;base64,AA==", media_type: "image/png" }
      : { data: "# Original document\n\n" + "Scrollable content\n\n".repeat(2200), media_type: "text/markdown" };
  });
  const snapshot = () => [
    { id: "page", text: "<ds-page src=\"C:/preview.html\" />" },
    { id: "image", text: "<ds-image src=\"C:/preview.png\" />" },
    { id: "document", text: "<ds-document src=\"C:/preview.md\" />" },
  ];
  const transcript = (messages: ReturnType<typeof snapshot>) => (
    <>{messages.map((message) => <RichMarkdown key={message.id} text={message.text} />)}</>
  );
  const { host, root } = await render(transcript(snapshot()));
  try {
    const frame = host.querySelector("iframe");
    const image = host.querySelector("img");
    const documentHeading = host.querySelector("h1");
    const scroll = documentHeading?.parentElement;
    assert(frame && image && scroll, "all three embeds must be loaded");
    scroll.scrollTop = 420;
    for (const event of ["focus", "visibilitychange", "resync"]) {
      await act(async () => {
        if (event === "focus") window.dispatchEvent(new testWindow.Event(event));
        if (event === "visibilitychange") document.dispatchEvent(new testWindow.Event(event));
        root.render(transcript(snapshot()));
      });
      assert(host.querySelector("iframe") === frame, `${event} preserves page identity`);
      assert(host.querySelector("img") === image, `${event} preserves image identity`);
      assert(host.querySelector("h1") === documentHeading, `${event} preserves document identity`);
      assert(scroll.isConnected && scroll.scrollTop === 420, `${event} preserves internal document scroll`);
      assert(pageReads === 1 && artifactReads === 2, `${event} must not refetch files`);
    }

    configureHtmlFileLoader(async () => "<main>Changed page</main>");
    configureLocalArtifactLoader(async (_path, kind) => kind === "image"
      ? { data: "data:image/png;base64,AQ==", media_type: "image/png" }
      : { data: "# Changed document", media_type: "text/markdown" });
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="chat-html-block"] [aria-label="Fullscreen"]')!.click());
    const pageReader = host.querySelector('[role="dialog"][aria-label="Fullscreen HTML page"]')!;
    const pageReload = pageReader.querySelector<HTMLButtonElement>('[aria-label="Reload"]');
    assert(pageReload, "the page reader exposes its reload control");
    await act(async () => {
      pageReload.dispatchEvent(new testWindow.MouseEvent("click", { bubbles: true }));
    });
    await act(async () => pageReader.querySelector<HTMLButtonElement>('[aria-label="Close fullscreen viewer"]')!.click());
    for (const label of ["preview.png", "preview.md"]) {
      if (label === "preview.md") await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Fullscreen preview.md"]')!.click());
      const menuTrigger = host.querySelector<HTMLButtonElement>(`button[aria-label="Actions for ${label}"]`);
      assert(menuTrigger, `${label} exposes an actions menu`);
      await act(async () => {
        menuTrigger.dispatchEvent(new testWindow.MouseEvent("click", { bubbles: true }));
      });
      const reloadItem = document.querySelector<HTMLButtonElement>(`button[aria-label="Reload ${label}"]`);
      assert(reloadItem, `${label} menu exposes a reload control`);
      await act(async () => {
        reloadItem.dispatchEvent(new testWindow.MouseEvent("click", { bubbles: true }));
      });
      if (label === "preview.md") await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Close fullscreen viewer"]')!.click());
    }
    assert(host.querySelector("iframe")?.getAttribute("srcdoc")?.includes("Changed page"), "reload renders changed page");
    assert(host.querySelector("img")?.getAttribute("src") === "data:image/png;base64,AQ==", "reload renders changed image");
    assert(host.querySelector("h1")?.textContent === "Changed document", "reload renders changed document");
  } finally {
    await act(async () => root.unmount());
    host.remove();
    configureHtmlFileLoader(null);
    configureLocalArtifactLoader(null);
  }
});

test("standalone ct directives preserve Windows and forward-slash paths", async () => {
  const windowsPath = "C:\\Users\\dev\\.codex\\generated_images\\windows.png";
  const forwardPath = "C:/Users/dev/.codex/generated_images/forward.png";
  const requested: string[] = [];
  configureLocalArtifactLoader(async (path, kind) => {
    assert(kind === "image", "path compatibility fixture should remain an image directive");
    requested.push(path);
    return { data: "data:image/png;base64,AA==", media_type: "image/png" };
  });

  const { host } = await render(
    <RichMarkdown text={`<ds-image src="${windowsPath}" />

<ds-image src="${forwardPath}" />`} />,
  );
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });

  assert(requested[0] === windowsPath, "Markdown must not consume backslashes before punctuation");
  assert(requested[1] === forwardPath, "forward-slash paths should remain unchanged");
  assert(host.querySelectorAll("[data-testid='chat-ds-image'] img").length === 2, "both path forms should render");
  configureLocalArtifactLoader(null);
});

test("ct directives inside code fences remain inert code", async () => {
  const { host } = await render(<RichMarkdown text={"```text\n<ds-image src=\"C:\\\\secret.png\" />\n```"} />);
  assert(!host.querySelector("[data-testid='chat-ds-image']"), "code-fenced directive is not executed");
  assert(host.textContent?.includes("<ds-image"), "literal directive remains visible");
});

test("html fullscreen survives a markdown parent rerender", async () => {
  const text = "<ds-html><b>stable fullscreen</b></ds-html>";
  const { host, root } = await render(<RichMarkdown text={text} fontScale={1} />);
  try {
    const openButton = host.querySelector<HTMLButtonElement>("button[title='Open in fullscreen']");
    assert(openButton, "fullscreen button rendered");
    await act(async () => {
      openButton.dispatchEvent(new testWindow.MouseEvent("click", { bubbles: true }));
    });
    const reader = host.querySelector("[role='dialog'][aria-label='Fullscreen HTML page']");
    assert(reader, "fullscreen opened");

    await act(async () => {
      root.render(<RichMarkdown text={text} fontScale={1.25} />);
    });
    assert(host.querySelector("[role='dialog'][aria-label='Fullscreen HTML page']") === reader, "the same fullscreen survives a parent rerender");
  } finally { await act(async () => root.unmount()); host.remove(); }
});

test("preview document CSP blocks network egress", () => {
  const doc = buildHtmlPreviewDocument("<b class=\"animate-pulse\">x</b>", {
    bg: "#000",
    fg: "#fff",
    accent: "#08f",
    muted: "#888",
    border: "#333",
  }, "window.__tailwindRuntimeLoaded = true;");
  assert(doc.includes("connect-src 'none'"), "connect-src is none");
  assert(doc.includes("default-src 'none'"), "default-src is none");
  assert(doc.includes("form-action 'none'"), "form-action is none");
  assert(!doc.includes("allow-same-origin"), "document never opts into same-origin");
  assert(doc.includes("window.__tailwindRuntimeLoaded = true"), "bundled Tailwind runtime is inline");
  assert(doc.includes("window.ct=Object.freeze"), "self-describing ct runtime is inline");
  assert(doc.includes("ct.file.pick(options)"), "user-picked file capability is documented");
  assert(doc.includes("ct.file.renderHtml(options)"), "sanitized local HTML capability is documented");
  assert(!doc.includes("<script src="), "preview loads no network scripts");
});

test("local HTML sanitization removes active and external content while keeping safe anchor links openable", () => {
  const result = sanitizeLocalHtml(`<!doctype html><html><head>
    <meta http-equiv="refresh" content="0;url=https://evil.test">
    <style>.safe{color:red}</style><style>.leak{background:url(https://evil.test/x)}</style>
    <script>location='https://evil.test/'+document.body.innerText</script>
  </head><body onload="steal()"><form action="https://evil.test"><button>Keep label</button></form>
    <a href="https://safe.example/doc" target="_top" onclick="steal()">Safe link</a>
    <a href="javascript:alert(1)">Bad js link</a>
    <a href="#details" target="_blank">Jump</a>
    <img src="https://evil.test/pixel"><img src="data:image/png;base64,AA==">
    <iframe src="https://evil.test"></iframe>
  </body></html>`);
  assert(!result.html.includes("evil.test"), "external active/subresource destinations are removed");
  assert(!result.html.includes("javascript:"), "javascript links are removed");
  assert(!result.html.includes("<script"), "scripts are removed");
  assert(!result.html.includes("<form"), "forms are unwrapped");
  assert(!result.html.includes("onload") && !result.html.includes("onclick"), "event handlers are removed");
  assert(result.html.includes('href="https://safe.example/doc"'), "safe external anchor href survives");
  assert(result.html.includes('target="_blank"') && result.html.includes('rel="noopener noreferrer"'), "safe external anchors open in a new tab with noopener");
  assert(result.html.includes('href="#details"') && !result.html.includes('href="#details" target='), "section anchor stays in-frame without target");
  assert(result.html.includes("Keep label") && result.html.includes("Safe link"), "safe content remains");
  assert(result.html.includes("data:image/png;base64,AA=="), "embedded raster image remains");
  assert(result.removed >= 9, "sanitizer reports removed active content");
});

test("local HTML sanitization preserves safe styles and document attrs while stripping external CSS and escapes", () => {
  const result = sanitizeLocalHtml(`<!doctype html>
  <html lang="en" class="dark">
  <head>
    <meta charset="utf-8">
    <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter">
    <style>
      @import url('https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@400;600&display=swap');
      :root { --card: #161b22; }
      body { background: #0d1117; color: #e6edf3; }
      .card { background: var(--card); filter: url(#glow); border: 1px solid #30363d; }
      .card::before { content: "\\2192"; }
      .remote { background-image: url(https://cdn.example/bg.png); padding: 12px; }
    </style>
    <style>.obfuscated { background: \\75 rl(https://evil.test/x); }</style>
  </head>
  <body class="bg-slate-950 text-slate-100" style="background: url(https://evil.test/body.png); padding: 16px">
    <section class="card">Local explainer content</section>
  </body>
  </html>`);
  assert(!result.html.includes("fonts.googleapis.com") && !result.html.includes("display=swap"), "external font imports including semicolons in query strings are completely removed");
  assert(!result.html.includes("cdn.example") && !result.html.includes("evil.test"), "external CSS URLs and escape bypasses are removed");
  assert(result.html.includes("--card: #161b22"), "safe CSS rules in the same stylesheet survive @import removal");
  assert(result.html.includes("filter: url(#glow)"), "local SVG fragment URLs survive");
  assert(result.html.includes('content: "\\2192"'), "legitimate CSS character escapes in content survive");
  assert(result.html.includes("padding: 12px"), "sibling declarations survive unsafe url() scrubbing");
  assert(result.htmlClass === "dark", "html class is preserved");
  assert(result.bodyClass === "bg-slate-950 text-slate-100", "body class is preserved");
  assert(result.bodyStyle?.includes("padding: 16px") && !result.bodyStyle.includes("evil.test"), "safe body inline style survives external url() scrubbing");
  assert(result.html.includes("Local explainer content"), "page body content survives");

  const doc = buildHtmlPreviewDocument(result.html, {
    bg: "#0d1117", fg: "#c9d1d9", accent: "#58a6ff", muted: "#8b949e", border: "#30363d",
  }, "", result);
  assert(doc.includes('<html class="dark">'), "preview document keeps sanitized html class");
  assert(doc.includes('class="bg-slate-950 text-slate-100"'), "preview document keeps sanitized body class");
  assert(doc.includes("padding: 16px"), "preview document keeps sanitized body style");
  assert(doc.includes("connect-src 'none'"), "preview document retains strict CSP");
});

test("sanitizeLocalHtml remains self-contained when serialized into iframe runtime", () => {
  const standalone = new Function("window", "document", `return (${sanitizeLocalHtml.toString()});`)(testWindow, document) as typeof sanitizeLocalHtml;
  const result = standalone("<style>@import url(https://evil.test/f.css); .ok{color:#fff}</style><p>hi</p><script>bad()</script>");
  assert(result.html.includes(".ok{color:#fff}") && result.html.includes("<p>hi</p>"), "serialized sanitizer preserves safe CSS and HTML");
  assert(!result.html.includes("evil.test") && !result.html.includes("bad()"), "serialized sanitizer strips external CSS and scripts");
});

test("late HTML size reports keep the existing preview viewport and sandbox", async () => {
  const view = await render(<RichMarkdown text={"<ds-html><main>opaque page</main></ds-html>"} />);
  try {
    const frame = view.host.querySelector<HTMLIFrameElement>("iframe")!;
    const viewport = view.host.querySelector<HTMLElement>('[data-testid="chat-html-block"]')!;
    const reserved = viewport.style.height;
    assert(reserved === "320px", "the whole page card retains its HTML cap from first paint");
    for (const height of [1, 318.2, 1800, 100000]) {
      const event = new testWindow.Event("message");
      Object.defineProperties(event, { source: { value: frame.contentWindow }, data: { value: { source: "ct-html-preview", action: "size", token: htmlPreviewIdentity("<main>opaque page</main>"), width: 0, height } } });
      await act(async () => { testWindow.dispatchEvent(event); });
      assert(view.host.querySelector("iframe") === frame, "a size report does not replace the sandbox");
      assert(viewport.style.height === reserved, "size reports do not resize the shown card");
    }
  } finally { await act(async () => view.root.unmount()); view.host.remove(); }
});

test("only this sandbox and content token can supply a future HTML first-paint size", async () => {
  const { HtmlPreviewBlock } = await import("./HtmlPreviewBlock");
  const { ChatRowUiScopeProvider } = await import("./chatRowUiState");
  const source = "<p>unique cached HTML frame</p>";
  const views: Array<{ host: HTMLDivElement; root: Root }> = [];
  const open = async (row: string) => {
    const view = await render(<ChatRowUiScopeProvider rowKey={row}><HtmlPreviewBlock text={source} /></ChatRowUiScopeProvider>);
    views.push(view);
    return view;
  };
  try {
    const a = await open("html-reservation-A");
    const iframe = a.host.querySelector<HTMLIFrameElement>("iframe")!;
    const card = a.host.querySelector<HTMLElement>('[data-testid="chat-html-block"]')!;
    const send = async (sender: unknown, token: string) => {
      const event = new testWindow.Event("message");
      Object.defineProperties(event, { source: { value: sender }, data: { value: { source: "ct-html-preview", action: "size", token, width: 0, height: 40 } } });
      await act(async () => testWindow.dispatchEvent(event));
    };
    await send(null, htmlPreviewIdentity(source));
    await send(iframe.contentWindow, "other-content-token");
    const b = await open("html-reservation-B");
    assert(b.host.querySelector<HTMLElement>('[data-testid="chat-html-block"]')!.style.height === "320px", "unrelated reports do not warm the size cache");
    await send(iframe.contentWindow, htmlPreviewIdentity(source));
    assert(card.style.height === "320px", "the measured sandbox keeps its existing reservation");
    const c = await open("html-reservation-C");
    assert(c.host.querySelector<HTMLElement>('[data-testid="chat-html-block"]')!.style.height === "80px", "a future row can choose its already known size before paint");
  } finally {
    for (const view of views) { await act(async () => view.root.unmount()); view.host.remove(); }
  }
});

test("ds-page Code view displays loaded HTML source rather than directive tag", async () => {
  const path = "/private/tmp/demo/explainer.html";
  const pageHtml = "<!doctype html><html><head><style>@import url('https://fonts.googleapis.com/css2?family=Inter'); .title{color:#fff}</style></head><body><h1 class='title'>Explainer</h1></body></html>";
  configureHtmlFileLoader(async () => pageHtml);
  const { host, root } = await render(<RichMarkdown text={`<ds-page src="${path}" />`} />);
  try {
    await act(async () => { await Promise.resolve(); });
    const frame = host.querySelector("iframe[data-testid='chat-html-preview-frame']");
    const srcdoc = frame?.getAttribute("srcdoc") ?? "";
    assert(srcdoc.includes(".title{color:#fff}") && srcdoc.includes("Explainer"), "ds-page renders preserved CSS and content");
    assert(!srcdoc.includes("fonts.googleapis.com"), "external font import is stripped");
    const opener = host.querySelector<HTMLButtonElement>('button[aria-label="Fullscreen"]')!;
    await act(async () => opener.click());
    const reader = host.querySelector('[role="dialog"][aria-label="Fullscreen HTML page"]')!;
    const codeButton = Array.from(reader.querySelectorAll<HTMLButtonElement>("button")).find((button) => button.textContent?.includes("Code"));
    assert(codeButton, "Code toggle button is rendered");
    await act(async () => { codeButton.dispatchEvent(new testWindow.MouseEvent("click", { bubbles: true })); });
    assert(reader.textContent?.includes("<!doctype html>"), "the reader's Code view renders the loaded HTML file source");
  } finally {
    await act(async () => root.unmount());
    host.remove();
    configureHtmlFileLoader(null);
  }
});

test("non-html fences still render as code, not previews", async () => {
  const { host } = await render(<RichMarkdown text={"```ts\nconst a = 1;\n```"} />);
  assert(!host.querySelector("iframe"), "ts fence must not produce an iframe");
  assert(host.querySelector("[data-testid='chat-code-block']"), "ts fence renders a code block");
});

test("markdown images reserve a frame through load, failure, src swaps and page remount", async () => {
  const { clearRememberedChatImageSizes, lockPendingChatImage } = await import("./MarkdownImage");
  const { LocalArtifactScope } = await import("./LocalArtifactScope");
  const { ChatRowUiScopeProvider } = await import("./chatRowUiState");
  clearRememberedChatImageSizes();
  const src = "/qa-stress-assets/126.png";
  const card = (rowKey = "same-message") => <LocalArtifactScope tabId="owner"><ChatRowUiScopeProvider rowKey={rowKey}><RichMarkdown text={`![fixture](${src})`} /></ChatRowUiScopeProvider></LocalArtifactScope>;
  let reserved: string | null = null;
  const first = await render(card());
  try {
    const img = first.host.querySelector<HTMLImageElement>("img")!;
    const frame = img.parentElement!;
    reserved = frame.getAttribute("style");
    assert(frame.style.width !== "" && frame.style.aspectRatio !== "", "both axes are reserved before loading");
    Object.defineProperties(img, { naturalWidth: { configurable: true, value: 2200 }, naturalHeight: { configurable: true, value: 1200 } });
    await act(async () => { img.dispatchEvent(new testWindow.Event("load")); });
    assert(frame.getAttribute("style") === reserved, "natural dimensions do not resize the frame");
    img.setAttribute("src", "/qa-stress-assets/126-resize.png?v=1");
    assert(lockPendingChatImage(img) === false, "the viewport does not replace an owned frame with a temporary image lock");
    await act(async () => { img.dispatchEvent(new testWindow.Event("error")); });
    assert(frame.getAttribute("style") === reserved, "failure stays in the same frame");
    assert(first.host.querySelector('[aria-label="fixture not available"]'), "failure stays reachable");
    const retry = Array.from(first.host.querySelectorAll("button")).find(button => button.textContent === "Try again")!;
    assert(retry, "retry is available inside the failed frame");
    await act(async () => { retry.click(); });
    assert(frame.getAttribute("style") === reserved, "retry does not resize the frame");
  } finally { await act(async () => first.root.unmount()); first.host.remove(); }
  const second = await render(card());
  try {
    const img = second.host.querySelector<HTMLImageElement>("img")!;
    assert(img.parentElement!.getAttribute("style") === reserved, "the same row retains its reservation across page remount");
  } finally { await act(async () => second.root.unmount()); second.host.remove(); }
  const fresh = await render(card("another-message"));
  try {
    assert(fresh.host.querySelector<HTMLImageElement>("img")!.parentElement!.style.width === "587px", "a fresh row can use dimensions already known at first paint");
  } finally { await act(async () => fresh.root.unmount()); fresh.host.remove(); clearRememberedChatImageSizes(); }
});

test("repeated markdown image sources keep each authored size, including a single given side", async () => {
  const { MarkdownImage, clearRememberedChatImageSizes, rememberChatImageSize } = await import("./MarkdownImage");
  const { ChatRowUiScopeProvider } = await import("./chatRowUiState");
  clearRememberedChatImageSizes();
  const src = "/same-picture.png";
  rememberChatImageSize(src, 640, 480);
  const view = await render(<ChatRowUiScopeProvider rowKey="authored-sizes">
    <MarkdownImage src={src} alt="small" width={16} height={16} />
    <MarkdownImage src={src} alt="large" width={640} height={480} />
    <MarkdownImage src={src} alt="width only" width={32} />
    <MarkdownImage src={src} alt="height only" height={24} />
    <MarkdownImage src={src} alt="styled" style={{ width: 20, height: 10 }} />
  </ChatRowUiScopeProvider>);
  try {
    const frames = Array.from(view.host.querySelectorAll<HTMLImageElement>("img"), image => image.parentElement!);
    assert(frames[0].style.width === "16px" && frames[0].style.height === "16px", "a small authored image keeps both dimensions");
    assert(frames[1].style.width === "640px" && frames[1].style.height === "480px", "the repeated source does not inherit the first reservation");
    assert(frames[2].style.width === "32px" && frames[2].style.aspectRatio !== "", "one given width uses a first-paint aspect ratio");
    assert(frames[3].style.height === "24px" && frames[3].style.width === "32px", "one given height determines its own frame");
    assert(frames[4].style.width === "20px" && frames[4].style.height === "10px", "authored CSS dimensions are preserved too");
    assert(frames.every(frame => frame.style.minHeight === ""), "authored sizes have no generic preview minimum height");
    const before = frames.map(frame => frame.getAttribute("style"));
    await act(async () => {
      for (const image of view.host.querySelectorAll("img")) image.dispatchEvent(new testWindow.Event("error"));
    });
    assert(frames.every((frame, index) => frame.getAttribute("style") === before[index]), "failure keeps each authored frame");
  } finally { await act(async () => view.root.unmount()); view.host.remove(); clearRememberedChatImageSizes(); }
});

test("one-sided image frames retain their first unknown ratio after decoding and paging", async () => {
  const { MarkdownImage, clearRememberedChatImageSizes } = await import("./MarkdownImage");
  const { ChatRowUiScopeProvider } = await import("./chatRowUiState");
  clearRememberedChatImageSizes();
  const src = "/one-sided-unknown.png";
  const card = () => <ChatRowUiScopeProvider rowKey="one-sided-unknown">
    <MarkdownImage src={src} alt="width" width={120} />
    <MarkdownImage src={src} alt="height" height={120} />
    <MarkdownImage src={src} alt="other width" width={240} />
  </ChatRowUiScopeProvider>;
  const first = await render(card());
  let reserved: (string | null)[] = [];
  try {
    const images = Array.from(first.host.querySelectorAll<HTMLImageElement>("img"));
    reserved = images.map(image => image.parentElement!.getAttribute("style"));
    assert(images[0].parentElement!.style.width === "120px", "the given width is used without a prefilled size");
    assert(images[1].parentElement!.style.height === "120px", "the given height is used without a prefilled size");
    assert(images[2].parentElement!.style.width === "240px", "different given geometry retains its own width");
    await act(async () => {
      for (const image of images) {
        Object.defineProperties(image, { naturalWidth: { configurable: true, value: 120 }, naturalHeight: { configurable: true, value: 240 } });
        image.dispatchEvent(new testWindow.Event("load"));
      }
    });
    assert(images.every((image, index) => image.parentElement!.getAttribute("style") === reserved[index]), "late portrait dimensions do not alter any mounted frame");
  } finally { await act(async () => first.root.unmount()); first.host.remove(); }
  const remounted = await render(card());
  try {
    assert(Array.from(remounted.host.querySelectorAll("img")).every((image, index) => image.parentElement!.getAttribute("style") === reserved[index]), "paging back keeps the original ratio for each given geometry");
  } finally { await act(async () => remounted.root.unmount()); remounted.host.remove(); clearRememberedChatImageSizes(); }
});

let failures = 0;
for (const [name, fn] of tests) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failures += 1;
    console.error(`  ✗ ${name}: ${(error as Error).message}`);
  }
}
if (failures > 0) {
  console.error(`${failures} of ${tests.length} tests failed`);
  process.exit(1);
}
console.log(`✓ ${tests.length} tests passed`);
