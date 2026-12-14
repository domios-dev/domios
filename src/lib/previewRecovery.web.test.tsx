import { type DaemonFake, muxMockFetch, settleDaemon } from "./muxMockFetch.testdata";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { configureHtmlFileLoader, configureLocalArtifactLoader, configureLocalArtifactOpener, LocalArtifactScope, RichMarkdown } from "@codeterm/chat-ui";
import { clearMediaLeaseCache, configureMediaLeaseLoader } from "../../packages/chat-ui/src/blocks/mediaLease";
import { configureMediaInspector } from "../../packages/chat-ui/src/blocks/mediaInspector";
import { __setListenForTest } from "./bridge";
import { configureLocalPreviews, previewFailureMessage } from "./configureLocalPreviews";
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
  ["preview_outside", "Preview unavailable", /outside the folders/],
  ["preview_private", "Preview unavailable", /private/],
  ["preview_unsupported", "Preview unavailable", /format/],
])("explains %s in plain words", (code, message, expected) => {
  const error = new WebApiError(404, "/api/tabs/own-tab/preview/read", JSON.stringify({ error: { code, message } }));
  expect(previewFailureMessage(error, "own-tab", false)).toMatch(expected);
});

it("explains a timeout", () => {
  expect(previewFailureMessage(new DOMException("The operation timed out.", "TimeoutError"), "own-tab", false)).toMatch(/too long/);
});
