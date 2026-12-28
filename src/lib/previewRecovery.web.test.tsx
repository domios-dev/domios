import { type DaemonFake, muxMockFetch, settleDaemon } from "./muxMockFetch.testdata";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { configureHtmlFileLoader, configureLocalArtifactLoader, configureLocalArtifactOpener, LocalArtifactScope, RichMarkdown } from "@codeterm/chat-ui";
import { clearMediaLeaseCache, configureMediaLeaseLoader, leaseLocalMedia } from "../../packages/chat-ui/src/blocks/mediaLease";
import { configureMediaInspector } from "../../packages/chat-ui/src/blocks/mediaInspector";
import { __setListenForTest } from "./bridge";
import { configureLocalPreviews, previewFailureMessage } from "./configureLocalPreviews";
import { createPreviewRecovery } from "./previewRecovery";
import { selfHost, setTokenFor, WebApiError } from "./webApi";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | null = null;
let host: HTMLDivElement;

const pairs = [1, 2, 3].map(n => `<ds-compare before="C:/pad/a${n}.png" after="C:/pad/b${n}.png" />`).join("\n\n");
const refusal = (code: string, message = "Preview unavailable", status = 404) =>
  Response.json({ error: { code, message } }, { status });

function serve(daemon: (path: string, body: { path?: string }) => Response | Promise<Response>) {
  vi.stubGlobal("fetch", muxMockFetch((async (input: string, init?: RequestInit) =>
    daemon(new URL(input).pathname, JSON.parse(String(init?.body)))) as DaemonFake));
}

async function show(markdown: string) {
  await act(async () => root?.render(
    <LocalArtifactScope tabId="own-tab"><RichMarkdown text={markdown} /></LocalArtifactScope>,
  ));
  await act(settleDaemon);
}

beforeEach(() => {
  __setListenForTest(async () => () => {});
  localStorage.clear();
  setTokenFor(selfHost(), "preview-fixture-token");
  configureLocalPreviews();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  __setListenForTest(null);
  await act(async () => root?.unmount());
  host.remove();
  vi.unstubAllGlobals();
  configureHtmlFileLoader(null);
  configureLocalArtifactLoader(null);
  configureLocalArtifactOpener(null);
  configureMediaLeaseLoader(null);
  configureMediaInspector(null);
  clearMediaLeaseCache();
  localStorage.clear();
});

it("waits for the reference index by itself when several comparisons arrive before it is ready", async () => {
  let indexed = false;
  let prepares = 0;
  serve((path, body) => {
    if (path.endsWith("/preview/prepare")) {
      prepares += 1;
      indexed = true;
      return Response.json({ state: "ready", index_id: "idx" });
    }
    return indexed ? Response.json({ lease: `lease-${body.path!.slice(-6, -4)}` }) : refusal("preview_indexing");
  });
  await show(pairs);
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(host.querySelectorAll('[data-testid="chat-ds-compare"] img')).toHaveLength(6);
  expect(prepares).toBe(1);
});

it("keeps a shared lease alive when the card that requested it is replaced", async () => {
  const pending: (() => void)[] = [];
  configureMediaLeaseLoader((_tab, path, signal) => new Promise((resolve, reject) => {
    signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
    pending.push(() => resolve(`http://daemon.test/${path.slice(-6)}`));
  }));
  for (const key of ["live-row", "stored-row"]) {
    await act(async () => root?.render(
      <LocalArtifactScope key={key} tabId="own-tab"><RichMarkdown text={pairs.split("\n\n")[0]} /></LocalArtifactScope>,
    ));
  }
  await act(async () => pending.forEach(finish => finish()));
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(host.querySelectorAll("img")).toHaveLength(2);
});

it("opens a file the daemon already allows while the index cannot be built", async () => {
  serve(path => path.endsWith("/preview/prepare")
    ? refusal("preview_index_failed")
    : Response.json({ data: "# Own report", media_type: "text/markdown" }));
  await show('<ds-document src="C:/pad/own.md" />');
  expect(host.querySelector("h1")?.textContent).toBe("Own report");
});

it("names the reason on the card and lets Retry recover", async () => {
  let missing = true;
  serve(() => missing ? refusal("preview_missing") : Response.json({ lease: "back" }));
  await show(pairs.split("\n\n")[0]);
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("This file does not exist");
  missing = false;
  await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Retry loading media"]')!.click());
  await act(settleDaemon);
  expect(host.querySelectorAll("img")).toHaveLength(2);
});

it("never requests a file named by an outside sender", async () => {
  const requested = vi.fn(() => Response.json({ lease: "leak" }));
  serve(requested);
  await act(async () => root?.render(<LocalArtifactScope tabId="own-tab">
    <RichMarkdown text={pairs} interactivePreviews={false} localArtifacts={false} />
  </LocalArtifactScope>));
  await act(settleDaemon);
  expect(requested).not.toHaveBeenCalled();
  expect(host.querySelector("img")).toBeNull();
});

it.each([
  ["preview_missing", "Preview unavailable", /does not exist/],
  ["preview_too_large", "Preview exceeds 10485760 bytes", /too large.*10 MB/],
  ["preview_too_large", "Preview exceeds 100000000 pixels", /too large.*100 megapixels/],
  ["preview_unshared", "Preview unavailable", /No message here grants this file/],
  ["preview_bad_path", "Preview unavailable", /network and device paths are not allowed/],
  ["preview_private", "Preview unavailable", /private/],
  ["preview_unsupported", "Preview unavailable", /format/],
])("explains %s in plain words", (code, message, expected) => {
  const error = new WebApiError(404, "/api/tabs/own-tab/preview/read", JSON.stringify({ error: { code, message } }));
  expect(previewFailureMessage(error, "own-tab", false)).toMatch(expected);
});

it("drops the shared request once every card that shows the file is gone", async () => {
  const signals: AbortSignal[] = [];
  configureMediaLeaseLoader((_tab, _path, signal) => {
    signals.push(signal!);
    return new Promise(() => {});
  });
  await show(pairs.split("\n\n")[0]);
  expect(signals.map(signal => signal.aborted)).toEqual([false, false]);
  await act(async () => root?.render(null));
  expect(signals.map(signal => signal.aborted)).toEqual([true, true]);
});

async function failFirstImage() {
  await act(async () => host.querySelector("img")!.dispatchEvent(new Event("error")));
  await act(settleDaemon);
}

it("shows all 120 pictures of 60 comparisons while loading only a few at once", async () => {
  let running = 0;
  let most = 0;
  serve(async (path, body) => {
    // The one batched size request is not a picture load.
    if (path.endsWith("/preview/check")) return Response.json({ paths: [], home: null, media: [] });
    running += 1;
    most = Math.max(most, running);
    await Promise.resolve();
    running -= 1;
    return Response.json({ lease: body.path!.slice(7, -4) });
  });
  const message = Array.from({ length: 60 }, (_, n) => `<ds-compare before="C:/pad/a${n}.png" after="C:/pad/b${n}.png" />`);
  await show(message.join("\n\n"));
  // Each round settles at least one more group, so this ends without a clock.
  for (let round = 0; round < 120 && host.querySelectorAll("img").length < 120; round += 1) await act(settleDaemon);
  expect(host.querySelectorAll('[data-testid="chat-ds-compare"] img')).toHaveLength(120);
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(new Set([...host.querySelectorAll("img")].map(image => image.src)).size).toBe(120);
  expect(most).toBeLessThanOrEqual(4);
});

it("gives an abandoned queued picture's place to the next one", async () => {
  const asked: string[] = [];
  configureMediaLeaseLoader((_tab, path) => {
    asked.push(path);
    return new Promise(() => {});
  });
  const cards = [1, 2, 3, 4, 5, 6].map(() => new AbortController());
  const leases = cards.map((card, n) => leaseLocalMedia("own-tab", `${n}.png`, card.signal).catch(() => "gone"));
  expect(asked).toEqual(["0.png", "1.png", "2.png", "3.png"]);
  cards[4].abort();
  expect(await leases[4]).toBe("gone");
  cards[0].abort();
  await settleDaemon();
  expect(asked).toEqual(["0.png", "1.png", "2.png", "3.png", "5.png"]);
});

it("leases a picture again by itself each time its address stops working", async () => {
  let leases = 0;
  serve(path => Response.json(path.endsWith("/media/lease") ? { lease: `lease-${leases += 1}` } : {}));
  await show(pairs.split("\n\n")[0]);
  const first = host.querySelector("img")!.src;
  await failFirstImage();
  const second = host.querySelector("img")!.src;
  await act(async () => host.querySelector("img")!.dispatchEvent(new Event("load")));
  await failFirstImage();
  expect(new Set([first, second, host.querySelector("img")!.src]).size).toBe(3);
  expect(leases).toBe(4);
  expect(host.querySelector('[role="alert"]')).toBeNull();
});

it.each(["audio", "video"])("renews broken %s only once, even when its header loads", async (kind) => {
  let leases = 0;
  serve(path => Response.json(path.endsWith("/media/lease") ? { lease: `lease-${leases += 1}` } : {}));
  await show(`<ds-${kind} src="C:/pad/broken.${kind === "audio" ? "mp3" : "mp4"}" />`);
  let lastPlayer: Element | null = null;
  for (let failure = 0; failure < 2; failure += 1) {
    lastPlayer = host.querySelector(kind)!;
    expect(lastPlayer).not.toBeNull();
    await act(async () => {
      lastPlayer!.dispatchEvent(new Event("loadedmetadata"));
      lastPlayer!.dispatchEvent(new Event("error"));
    });
    await act(settleDaemon);
  }
  await act(async () => {
    lastPlayer!.dispatchEvent(new Event("loadedmetadata"));
    lastPlayer!.dispatchEvent(new Event("error"));
  });
  await act(settleDaemon);
  expect(leases).toBe(2);
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("playback failed");
  if (kind === "video") {
    expect(host.querySelector("video")).toBeNull();
    expect(host.querySelector('button[aria-label="Retry loading media"]')).not.toBeNull();
  }
});

it("shows Retry when a comparison image cannot be decoded", async () => {
  serve(() => Response.json({ lease: "broken" }));
  await show(pairs.split("\n\n")[0]);
  await failFirstImage();
  expect(host.querySelectorAll("img")).toHaveLength(2);
  await failFirstImage();
  expect(host.querySelector('button[aria-label="Retry loading media"]')).not.toBeNull();
});

const busyError = (detail: string) => new WebApiError(429, "/api/tabs/own-tab/media/lease",
  JSON.stringify({ error: { code: "preview_busy", message: detail } }));

it("spreads busy retries and stops after a fixed number", async () => {
  const waits: number[] = [];
  const load = vi.fn(async () => { throw busyError("Preview can be retried in 90000 ms"); });
  const recover = createPreviewRecovery({
    prepare: vi.fn(), random: () => 0.5, wait: async milliseconds => { waits.push(milliseconds); },
  });
  await expect(recover("own-tab", load)).rejects.toThrow();
  expect(load).toHaveBeenCalledTimes(3);
  expect(waits).toEqual([61_000, 61_000]);
});

it("gives up on an index that never settles", async () => {
  const prepare = vi.fn(async () => {});
  const load = vi.fn(async () => {
    throw new WebApiError(404, "/api", JSON.stringify({ error: { code: "preview_indexing", message: "" } }));
  });
  await expect(createPreviewRecovery({ prepare, wait: vi.fn() })("own-tab", load)).rejects.toThrow();
  expect(prepare).toHaveBeenCalledTimes(3);
  expect(load).toHaveBeenCalledTimes(4);
});

it("never retries for a card that is gone", async () => {
  const controller = new AbortController();
  const load = vi.fn(async () => { throw busyError("Preview can be retried in 1000 ms"); });
  const recover = createPreviewRecovery({ prepare: vi.fn(), wait: async () => controller.abort() });
  await expect(recover("own-tab", load, controller.signal)).rejects.toThrow();
  expect(load).toHaveBeenCalledTimes(1);
});

it("explains a timeout", () => {
  expect(previewFailureMessage(new DOMException("The operation timed out.", "TimeoutError"), "own-tab", false)).toMatch(/too long/);
});
