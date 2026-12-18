import { type DaemonFake, muxMockFetch, settleDaemon } from "./muxMockFetch.testdata";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AttachmentCapsule, configureHtmlFileLoader, configureLocalArtifactLoader, configureLocalArtifactOpener, localArtifactOpeningAvailable, LocalArtifactBlock, LocalArtifactScope, MessageBubble, RichMarkdown } from "@codeterm/chat-ui";
import { formatAttachmentMarker, type NormalizedChatMessage } from "@codeterm/chat-core";
import { ChangeFileView } from "../components/Terminal/tabPanel/ChangeFileView";
import { DocumentDetail } from "../components/Terminal/tabPanel/DocumentDetail";
import { configureLocalPreviews, previewFailureMessage } from "./configureLocalPreviews";
import { invoke, IS_WEB, __setListenForTest } from "./bridge";
import { clearRelayTarget, leaseMedia, selfHost, setRelayTarget, setTokenFor } from "./webApi";
import { clearMediaLeaseCache, configureMediaLeaseLoader } from "../../packages/chat-ui/src/blocks/mediaLease";
import { configureMediaInspector } from "../../packages/chat-ui/src/blocks/mediaInspector";
import { parseDsBlocks, localArtifactFromBlock, parseDsCanvasFile } from "@codeterm/chat-core";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | null = null;
let host: HTMLDivElement;
let fetchMock: ReturnType<typeof vi.fn>;
let retryOriginal: Promise<Response> | undefined;
const requests: { path: string; body: unknown }[] = [];
const previewImage = "data:image/jpeg;base64,cHJldmlldw==";
const originalImage = "data:image/png;base64,cGl4ZWw=";

beforeEach(() => {
  __setListenForTest(async () => () => {});
  expect(IS_WEB).toBe(true);
  requests.length = 0;
  retryOriginal = undefined;
  localStorage.clear();
  setTokenFor(selfHost(), "preview-fixture-token");
  configureLocalPreviews();
  fetchMock = vi.fn(async (input: string, init?: RequestInit) => {
    expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer preview-fixture-token");
    expect(init?.method).toBe("POST");
    const body = JSON.parse(String(init?.body)) as { path?: string; kind?: string; paths?: string[] };
    const path = new URL(input).pathname;
    if (path.endsWith("/preview/prepare")) return new Response(JSON.stringify({ state: "ready", index_id: "fixture" }), { headers: { "Content-Type": "application/json" } });
    requests.push({ path, body });
    if (body.path === "/work/forbidden.md") return new Response('{"error":"Preview unavailable"}', { status: 404 });
    if (body.kind === "image-original" && body.path === "/work/forbidden.png") {
      return retryOriginal ?? new Response('{"error":"Preview unavailable"}', { status: 404 });
    }
    const data = body.path === "/work/current.ts" ? { data: "const current = 42;", media_type: "text/plain" } : body.paths ? { paths: body.paths, home: "/home/fixture" }
      : body.kind === "image" ? { data: previewImage, media_type: "image/jpeg" }
      : body.kind === "image-original" ? { data: originalImage, media_type: "image/png" }
      : body.kind === "page" ? { data: "<main>REST page</main>", media_type: "text/html" }
      : { data: "# REST document", media_type: "text/markdown" };
    return new Response(JSON.stringify(data), { headers: { "Content-Type": "application/json" } });
  });
  vi.stubGlobal("fetch", muxMockFetch(fetchMock as DaemonFake));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  __setListenForTest(null);
  await act(async () => root?.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  configureHtmlFileLoader(null);
  configureLocalArtifactLoader(null);
  configureLocalArtifactOpener(null);
  configureMediaLeaseLoader(null);
  configureMediaInspector(null);
  clearMediaLeaseCache();
  localStorage.clear();
});

it("renders image, document and page embeds through invoke and authenticated webFetch", async () => {
  await act(async () => root?.render(<LocalArtifactScope tabId="owned-tab">
    <LocalArtifactBlock directive={{ kind: "image", path: "/work/pixel.png" }} renderMarkdown={(text) => text} />
    <LocalArtifactBlock directive={{ kind: "document", path: "/work/report.md" }} renderMarkdown={(text) => <RichMarkdown text={text} />} />
    <LocalArtifactBlock directive={{ kind: "page", path: "/work/view.html" }} renderMarkdown={(text) => text} />
  </LocalArtifactScope>));
  expect(host.querySelector('img[alt="pixel.png"]')?.getAttribute("src")).toBe(previewImage);
  expect(host.querySelector("h1")?.textContent).toBe("REST document");
  expect(host.querySelector('iframe[title="HTML preview"]')?.getAttribute("srcdoc")).toContain("REST page");
  expect(requests).toEqual([
    { path: "/api/tabs/owned-tab/preview/read", body: { path: "/work/pixel.png", kind: "image" } },
    { path: "/api/tabs/owned-tab/preview/read", body: { path: "/work/report.md", kind: "document" } },
    { path: "/api/tabs/owned-tab/preview/read", body: { path: "/work/view.html", kind: "page" } },
    { path: "/api/tabs/owned-tab/preview/check", body: { paths: ["/work/pixel.png"] } },
  ]);
  await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Actions for pixel.png"]')!.click());
  expect(document.querySelector<HTMLButtonElement>('button[aria-label="Reveal pixel.png"]')?.disabled).toBe(true);
});

it("renders a remote chat's canvas, canvas image, page and document from its owning tab", async () => {
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 800, 320));
  const canvasPath = "C:/pad/peer.canvas.json";
  const imagePath = "C:/pad/peer.png";
  const reads: { path: string; kind: string; canvas?: string }[] = [];
  fetchMock.mockImplementation(async (input: string, init?: RequestInit) => {
    expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer preview-fixture-token");
    expect(new URL(input).pathname).toBe("/api/mesh/relay-to");
    const request = JSON.parse(String(init?.body));
    expect(request.target_instance_id).toBe("board-host");
    expect(request.method).toBe("POST");
    if (request.path === "/api/tabs/host-tab/preview/prepare") {
      return Response.json({ ok: true, status: 200, data: { state: "ready", index_id: "host-fixture" } });
    }
    expect(request.path).toBe("/api/tabs/host-tab/preview/read");
    reads.push(request.body);
    const data = request.body.kind === "canvas" ? {
      data: JSON.stringify({ format: "domios.canvas/2", title: "Peer board", items: [
        { id: "picture", kind: "image", src: imagePath, x: 0, y: 0, w: 320, h: 200 },
      ] }),
      media_type: "application/json",
    } : request.body.kind === "image" ? { data: previewImage, media_type: "image/jpeg" }
      : request.body.kind === "page" ? { data: "<main>Peer page</main>", media_type: "text/html" }
      : { data: "# Peer document", media_type: "text/markdown" };
    return Response.json({ ok: true, status: 200, data });
  });
  await act(async () => root?.render(<LocalArtifactScope tabId="mesh:board-host/host-tab">
    <RichMarkdown text={`<ds-canvas src="${canvasPath}" />\n\n<ds-page src="C:/pad/peer.html" />\n\n<ds-document src="C:/pad/peer.md" />`} />
  </LocalArtifactScope>));
  await act(settleDaemon);
  expect(host.textContent).toContain("Peer board");
  expect(host.querySelector('[data-canvas-item="picture"] img')?.getAttribute("src")).toBe(previewImage);
  expect(host.querySelector('iframe[title="HTML preview"]')?.getAttribute("srcdoc")).toContain("Peer page");
  expect(host.querySelector("h1")?.textContent).toBe("Peer document");
  expect(reads).toEqual(expect.arrayContaining([
    { path: canvasPath, kind: "canvas" },
    { path: imagePath, kind: "image", canvas: canvasPath },
    { path: "C:/pad/peer.html", kind: "page" },
    { path: "C:/pad/peer.md", kind: "document" },
  ]));
});

it("sends the scoped batch check and refuses a missing tab before network access", async () => {
  expect(await invoke("check_local_preview_files", { paths: ["/work/report.md"], tabId: "owned-tab" })).toEqual({ paths: ["/work/report.md"], home: "/home/fixture" });
  expect(requests).toEqual([{ path: "/api/tabs/owned-tab/preview/check", body: { paths: ["/work/report.md"] } }]);
  await expect(invoke("read_local_preview_file", { path: "/work/report.md", kind: "document" })).rejects.toThrow("tab identity");
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

it("asks for media sizes without waiting for reference preparation", async () => {
  await invoke("check_local_preview_files", { paths: ["/work/shot.png"], tabId: "sizes-tab", sizesOnly: true });
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(requests).toEqual([{ path: "/api/tabs/sizes-tab/preview/check", body: { paths: ["/work/shot.png"] } }]);
});

it("reads home metadata without starting reference preparation", async () => {
  expect(await invoke("check_local_preview_files", { paths: [], tabId: "home-tab" })).toEqual({ paths: [], home: "/home/fixture" });
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(requests).toEqual([{ path: "/api/tabs/home-tab/preview/check", body: { paths: [] } }]);
});

it("shows REST refusals without rendering unavailable document contents", async () => {
  await act(async () => root?.render(<LocalArtifactScope tabId="owned-tab"><LocalArtifactBlock directive={{ kind: "document", path: "/work/forbidden.md" }} renderMarkdown={(text) => <RichMarkdown text={text} />} /></LocalArtifactScope>));
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("This file cannot be previewed");
  expect(host.querySelector('[role="alert"]')?.textContent).not.toContain("HTTP");
  expect(host.querySelector("h1")).toBeNull();
});

it("loads the side panel document reader through the same scoped REST bridge", async () => {
  await act(async () => root?.render(<DocumentDetail tabId="reader-tab" document={{ path: "/work/report.md", kind: "document", name: "report.md", shownAt: null }} home={null} onBack={() => {}} />));
  expect(host.querySelector("h1")?.textContent).toBe("REST document");
  expect(requests).toEqual([{ path: "/api/tabs/reader-tab/preview/read", body: { path: "/work/report.md", kind: "document" } }]);
  await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="More file actions"]')!.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0 })));
  const reveal = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(button => button.textContent?.includes("Reveal report.md"));
  expect(reveal?.disabled).toBe(true);
});

it("reads a changed source file through the authenticated tab-scoped web bridge", async () => {
  await act(async () => root?.render(<ChangeFileView tabId="change-owner" target="/work/current.ts" deleted={false} onDiff={() => {}} />));
  expect(host.querySelector("code")?.textContent).toContain("const current = 42;");
  expect(requests).toEqual([{ path: "/api/tabs/change-owner/preview/read", body: { path: "/work/current.ts", kind: "document" } }]);
  expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining("/api/tabs/change-owner/preview/read"), expect.objectContaining({ method: "POST", body: JSON.stringify({ path: "/work/current.ts", kind: "document" }) }));
});

it("loads a focused chip preview and opens its image via the authenticated attachment reader", async () => {
  await act(async () => root?.render(<LocalArtifactScope tabId="chip-owner"><AttachmentCapsule attachment={{ kind: "image", path: "/work/pixel.png", label: "image1" }} /></LocalArtifactScope>));
  const chip = host.querySelector<HTMLButtonElement>('button[aria-label="Open image pixel.png"]')!;
  expect(chip.querySelector("img")).toBeNull();
  await act(async () => chip.focus());
  expect(document.querySelector('[role="region"] img')?.getAttribute("src")).toBe(previewImage);
  await act(async () => chip.click());
  expect(document.querySelector('[role="dialog"] img')?.getAttribute("src")).toBe(previewImage);
  expect(requests).toEqual([{ path: "/api/tabs/chip-owner/preview/read", body: { path: "/work/pixel.png", kind: "image" } }]);
});

it.each(["Documents", "message capsule"])("downloads the scoped original from %s fullscreen", async (surface) => {
  const originalPath = "/work/stored.png";
  const previewPath = "/work/stored-model.jpg";
  const attachment = { kind: "image" as const, path: originalPath, previewPath, name: "pixel.png" };
  const isDocuments = surface === "Documents";
  await act(async () => root?.render(isDocuments
    ? <DocumentDetail tabId="image-owner" document={{ ...attachment, shownAt: null }} home={null} onBack={() => {}} />
    : <LocalArtifactScope tabId="image-owner"><AttachmentCapsule attachment={{ ...attachment, label: attachment.name }} /></LocalArtifactScope>));
  const openLabel = isDocuments ? "Fullscreen pixel.png" : "Open image pixel.png";
  await act(async () => host.querySelector<HTMLButtonElement>(`button[aria-label="${openLabel}"]`)!.click());
  expect(document.querySelector('[role="dialog"] img')?.getAttribute("src")).toBe(previewImage);
  expect(requests).toEqual([
    { path: "/api/tabs/image-owner/preview/read", body: { path: previewPath, kind: "image" } },
    // The Documents reader also asks for the picture's size before it arrives.
    ...(isDocuments ? [{ path: "/api/tabs/image-owner/preview/check", body: { paths: [previewPath] } }] : []),
  ]);
  const downloads: { href: string; name: string }[] = [];
  const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
    downloads.push({ href: this.getAttribute("href")!, name: this.download });
  });
  try {
    await act(async () => document.querySelector<HTMLButtonElement>('[role="dialog"] button[aria-label="Actions for pixel.png"]')!.click());
    await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Save pixel.png"]')!.click());
    expect(downloads).toEqual([{ href: originalImage, name: "pixel.png" }]);
    expect(requests[requests.length - 1]).toEqual({ path: "/api/tabs/image-owner/preview/read", body: { path: originalPath, kind: "image-original" } });
  } finally {
    click.mockRestore();
  }
});

it("shows an original read refusal and clears it while retrying the original", async () => {
  await act(async () => root?.render(<LocalArtifactScope tabId="image-owner"><AttachmentCapsule attachment={{ kind: "image", path: "/work/forbidden.png" }} /></LocalArtifactScope>));
  await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Open image forbidden.png"]')!.click());
  const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  try {
    const dialog = document.querySelector('[role="dialog"]')!;
    const openMenu = async () => {
      await act(async () => dialog.querySelector<HTMLButtonElement>('button[aria-label="Actions for forbidden.png"]')!.click());
    };
    expect(dialog.querySelector('button[aria-label="Close image"]')).not.toBeNull();
    await openMenu();
    await act(async () => document.querySelector<HTMLButtonElement>('button[aria-label="Save forbidden.png"]')!.click());
    expect(click).not.toHaveBeenCalled();
    expect(dialog.querySelector('[role="alert"]')?.textContent).toBe("Couldn't save the original image.");

    let resolveRetry!: (response: Response) => void;
    retryOriginal = new Promise<Response>(resolve => { resolveRetry = resolve; });
    await openMenu();
    await act(async () => document.querySelector<HTMLButtonElement>('button[aria-label="Save forbidden.png"]')!.click());
    expect(dialog.querySelector('[role="alert"]')).toBeNull();
    await openMenu();
    expect(document.querySelector<HTMLButtonElement>('button[aria-label="Save forbidden.png"]')?.disabled).toBe(true);
    await act(async () => {
      resolveRetry(Response.json({ data: originalImage, media_type: "image/png" }));
      await settleDaemon();
    });
    expect(click).toHaveBeenCalledOnce();
    expect(document.querySelector<HTMLButtonElement>('button[aria-label="Save forbidden.png"]')?.disabled).toBe(false);
  } finally {
    click.mockRestore();
  }
});

it("loads a sent surface snip in the system transcript through the owning tab preview route", async () => {
  const path = String.raw`C:\Users\dev\AppData\Local\Temp\codeterm-chat\snip-s1-1792392169841.png`;
  const message: NormalizedChatMessage = {
    id: "surface-snip",
    type: "user",
    inboundKind: "system",
    content: `## Browser snip from the user\n${formatAttachmentMarker(path, "image")}\n**Page:** wikipedia.org`,
  };
  await act(async () => root?.render(
    <LocalArtifactScope tabId="snip-owner">
      <MessageBubble message={message} origin={{ kind: "system", context: "surface-annotation" }} />
    </LocalArtifactScope>,
  ));
  const notice = host.querySelector<HTMLElement>('[data-testid="chat-system-event"]');
  expect(notice).toBeTruthy();
  await act(async () => notice?.querySelector<HTMLButtonElement>("button")?.click());
  const chip = host.querySelector<HTMLButtonElement>('button[aria-label="Open image snip-s1-1792392169841.png"]');
  expect(chip).toBeTruthy();
  await act(async () => chip?.focus());
  const image = document.querySelector('[role="region"] img[alt="snip-s1-1792392169841.png"]');
  expect(image?.getAttribute("src")).toBe(previewImage);
  expect(requests).toEqual([{
    path: "/api/tabs/snip-owner/preview/read",
    body: { path, kind: "image" },
  }]);
});

it("opens page, document, image and canvas through web relayTarget even when prepare indexes without SSE", async () => {
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 800, 320));
  setRelayTarget("peer-b", "Peer B");
  let prepareCount = 0;
  fetchMock.mockImplementation(async (input: string, init?: RequestInit) => {
    expect(new URL(input).pathname).toBe("/api/mesh/relay-to");
    const envelope = JSON.parse(String(init?.body)) as { target_instance_id?: string; path: string; body?: { path?: string; kind?: string } };
    expect(envelope.target_instance_id).toBe("peer-b");
    if (envelope.path === "/api/tabs/relayed-tab/preview/prepare") {
      prepareCount += 1;
      return Response.json({
        ok: true,
        status: 200,
        data: { state: prepareCount === 1 ? "indexing" : "ready", index_id: "relay-idx", waited: true },
      });
    }
    expect(envelope.path).toBe("/api/tabs/relayed-tab/preview/read");
    if (prepareCount < 2) {
      return Response.json({ ok: false, status: 404, data: { error: { code: "preview_indexing", message: "Preview unavailable" } }, error: "preview_indexing: Preview unavailable" });
    }
    const kind = envelope.body?.kind;
    const data = kind === "page" ? { data: "<main>Web relayed page</main>", media_type: "text/html" }
      : kind === "document" ? { data: "# Web relayed doc", media_type: "text/markdown" }
      : kind === "canvas" ? { data: JSON.stringify({ format: "domios.canvas/2", title: "Web board", items: [{ id: "n1", kind: "note", markdown: "Note", x: 0, y: 0, w: 200, h: 120 }] }), media_type: "application/json" }
      : { data: previewImage, media_type: "image/jpeg" };
    return Response.json({ ok: true, status: 200, data });
  });
  try {
    await act(async () => root?.render(
      <LocalArtifactScope tabId="relayed-tab">
        <RichMarkdown text={'<ds-page src="/remote/demo.html" />\n\n<ds-document src="/remote/doc.md" />\n\n<ds-image src="/remote/pic.png" />\n\n<ds-canvas src="/remote/board.canvas.json" />'} />
      </LocalArtifactScope>,
    ));
    await act(settleDaemon);
    expect(prepareCount).toBe(2);
    expect(host.querySelector('iframe[title="HTML preview"]')?.getAttribute("srcdoc")).toContain("Web relayed page");
    expect(host.querySelector("h1")?.textContent).toBe("Web relayed doc");
    expect(host.querySelector('img[alt="pic.png"]')?.getAttribute("src")).toBe(previewImage);
    expect(host.textContent).toContain("Web board");
  } finally {
    clearRelayTarget();
  }
});

it("shows a clear offline or asleep owning-machine state for remote blocks while keeping inline ds-html working", async () => {
  fetchMock.mockImplementation(async (input: string, init?: RequestInit) => {
    expect(new URL(input).pathname).toBe("/api/mesh/relay-to");
    const envelope = JSON.parse(String(init?.body)) as { target_instance_id?: string };
    if (envelope.target_instance_id === "cloud-asleep") {
      return Response.json({ error: { code: "machine_sleeping", message: "Cloud machine is asleep" } }, { status: 402 });
    }
    return Response.json({ error: { code: "peer_unroutable", message: "Peer offline" } }, { status: 503 });
  });

  await act(async () => root?.render(
    <LocalArtifactScope tabId="mesh:offline-host/remote-tab">
      <RichMarkdown text={'<ds-page src="/remote/page.html" />\n\n<ds-document src="/remote/doc.md" />\n\n<ds-image src="/remote/pic.png" />\n\n<ds-canvas src="/remote/board.canvas.json" />\n\n<ds-html><p>Inline still renders</p></ds-html>'} />
    </LocalArtifactScope>,
  ));
  await act(settleDaemon);

  const alerts = Array.from(host.querySelectorAll('[role="alert"]')).map(el => el.textContent ?? "");
  expect(alerts.filter(text => text.includes("The machine that has this file is offline.")).length).toBeGreaterThanOrEqual(3);
  expect(alerts.every(text => !text.includes("HTTP"))).toBe(true);
  expect(host.querySelector('[data-testid="chat-ds-canvas"]')?.textContent).toContain("The machine that has this file is offline.");
  const frames = Array.from(host.querySelectorAll('iframe[title="HTML preview"]'));
  expect(frames.some(frame => frame.getAttribute("srcdoc")?.includes("Inline still renders"))).toBe(true);

  await act(async () => root?.render(
    <LocalArtifactScope tabId="mesh:cloud-asleep/cloud-tab">
      <RichMarkdown text={'<ds-page src="/cloud/page.html" />'} />
    </LocalArtifactScope>,
  ));
  await act(settleDaemon);
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("The machine that has this file is asleep or offline.");

  expect(previewFailureMessage(new Error("/api/tabs/x/preview/read → HTTP 404: Preview unavailable"), "mesh:host/tab", false))
    .toBe("This file cannot be previewed. It may be missing or access is restricted.");

  configureLocalArtifactOpener(async () => {}, (tabId) => !tabId?.startsWith("mesh:"));
  expect(localArtifactOpeningAvailable("local-tab")).toBe(true);
  expect(localArtifactOpeningAvailable("mesh:offline-host/remote-tab")).toBe(false);
});

it("stops after one retry against an older peer whose prepare never waits and shows an update message", async () => {
  let prepareCalls = 0;
  fetchMock.mockImplementation(async (input: string, init?: RequestInit) => {
    expect(new URL(input).pathname).toBe("/api/mesh/relay-to");
    const envelope = JSON.parse(String(init?.body)) as { path: string };
    if (envelope.path === "/api/tabs/legacy-tab/preview/read") {
      return Response.json({ ok: false, status: 404, data: { error: "Preview unavailable" }, error: "HTTP 404: Preview unavailable" });
    }
    expect(envelope.path).toBe("/api/tabs/legacy-tab/preview/prepare");
    prepareCalls += 1;
    return Response.json({ ok: true, status: 200, data: { state: "indexing", index_id: "legacy-idx" } });
  });
  await act(async () => root?.render(
    <LocalArtifactScope tabId="mesh:legacy-peer/legacy-tab">
      <RichMarkdown text={'<ds-page src="/legacy/page.html" />'} />
    </LocalArtifactScope>,
  ));
  await act(settleDaemon);
  expect(prepareCalls).toBe(2);
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("The machine that has this file needs an update to preview it.");
});

it("leases local and Mesh remote media streaming URLs without base64 encoding", async () => {
  fetchMock.mockImplementation(async (input: string, init?: RequestInit) => {
    const pathname = new URL(input).pathname;
    if (pathname === "/api/tabs/local-tab/media/lease") {
      const body = JSON.parse(String(init?.body)) as { path: string };
      expect(body.path).toBe("/media/track.mp3");
      return Response.json({ lease: "lease-local-1" });
    }
    if (pathname === "/api/mesh/relay-to") {
      const envelope = JSON.parse(String(init?.body)) as { target_instance_id: string; path: string; body: { path: string } };
      expect(envelope.path).toBe("/api/tabs/remote-tab/media/lease");
      return Response.json({ ok: true, status: 200, data: { lease: `lease-${envelope.target_instance_id}` } });
    }
    return new Response("not found", { status: 404 });
  });

  const localUrl = await leaseMedia("local-tab", "/media/track.mp3");
  expect(localUrl).toBe(`${selfHost()}/api/tabs/local-tab/media/lease-local-1`);
  expect(localUrl.startsWith("data:")).toBe(false);

  const compositeUrl = await leaseMedia("mesh:peer-alpha/remote-tab", "/media/clip.mp4");
  expect(compositeUrl).toBe(`${selfHost()}/api/mesh/relay-media/peer-alpha/remote-tab/lease-peer-alpha`);

  setRelayTarget("peer-beta", "Peer Beta");
  try {
    const relayedUrl = await leaseMedia("remote-tab", "/media/hero.glb");
    expect(relayedUrl).toBe(`${selfHost()}/api/mesh/relay-media/peer-beta/remote-tab/lease-peer-beta`);
  } finally {
    clearRelayTarget();
  }
});

it("validates all 4 rich media ds-blocks and canvas item kinds", () => {
  const markdown = [
    '<ds-audio src="/media/voice.mp3" label="Take 1" meta="0:18" pick="Pick Take 1" />',
    '<ds-video src="/media/reel.mp4" poster="/media/reel.jpg" label="Vertical Cut" meta="640x1152" pick="Use reel" />',
    '<ds-model3d src="/media/rig.glb" poster="/media/rig.png" clip="Walk" label="Hero" meta="12k tris" pick="Approve" />',
    '<ds-compare before="/media/v1.png" after="/media/v2.png" label="Grade" meta="v1 vs v2" pick="Keep v2" />',
  ].join("\n\n");

  const blocks = parseDsBlocks(markdown).filter((seg) => seg.type === "block");
  expect(blocks.map((seg) => seg.block.kind)).toEqual(["audio", "video", "model3d", "compare"]);
  expect(blocks.map((seg) => localArtifactFromBlock(seg.block)?.kind)).toEqual(["audio", "video", "model3d", "compare"]);

  const canvas = parseDsCanvasFile(JSON.stringify({
    format: "domios.canvas/2",
    items: [
      { kind: "audio", src: "/media/voice.mp3", label: "Take 1" },
      { kind: "video", src: "/media/reel.mp4", poster: "/media/reel.jpg" },
      { kind: "model3d", src: "/media/rig.glb", clip: "Walk" },
      { kind: "compare", before: "/media/v1.png", after: "/media/v2.png" },
    ],
  }));
  expect(canvas.ok).toBe(true);
});
