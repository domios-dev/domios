import { Window } from "happy-dom";
import { describe, expect, it, vi } from "vitest";
import { PLUGIN_UI_MONITOR } from "./pluginUiMonitor";

async function fixture(run: (win: Window, send: ReturnType<typeof vi.fn>) => Promise<void>) {
  const win = new Window();
  const send = vi.fn();
  Object.assign(win, { ct: { __reportUiState: (state: unknown) => send({__ctUiState:state}, "*") } });
  win.document.body.innerHTML = '<div id="ct-root"></div>';
  win.eval(PLUGIN_UI_MONITOR);
  win.document.dispatchEvent(new win.Event("DOMContentLoaded"));
  try { await run(win, send); } finally { await win.close(); }
}

describe("plugin document runtime reporting", () => {
  it("keeps rendered content usable after browser resize delivery notifications", async () => {
    await fixture(async (win, send) => {
      for (const message of ["ResizeObserver loop completed with undelivered notifications.", "ResizeObserver loop limit exceeded"]) {
        win.dispatchEvent(new win.ErrorEvent("error", { message }));
      }
      win.document.getElementById("ct-root")!.innerHTML = "<button>configuration</button>";
      await new Promise<void>((resolve) => {
        const observer = new win.MutationObserver(() => { observer.disconnect(); resolve(); });
        observer.observe(win.document.body, { childList: true, subtree: true });
        win.document.getElementById("ct-root")!.append("ready");
      });
      expect(send).toHaveBeenLastCalledWith({ __ctUiState: { status: "ready", reason: undefined } }, "*");
      expect(send.mock.calls.some(([payload]) => payload.__ctUiState.status === "error")).toBe(false);
      win.dispatchEvent(new win.ErrorEvent("error", { message: "ResizeObserver loop limit exceeded", error: new Error("script exception") }));
      expect(send).toHaveBeenLastCalledWith({ __ctUiState: { status: "error", reason: "ResizeObserver loop limit exceeded" } }, "*");
    });
  });
  it("reports an empty builder mount instead of a silent blank frame", async () => {
    await fixture(async (_win, send) => {
      expect(send).toHaveBeenCalledWith({ __ctUiState: { status: "empty", reason: expect.stringContaining("#ct-root") } }, "*");
    });
  });
  it("reports a mount exception even if the bridge already ran", async () => {
    await fixture(async (win, send) => {
      win.dispatchEvent(new win.ErrorEvent("error", { message: "Target container is not a DOM element." }));
      expect(send).toHaveBeenLastCalledWith({ __ctUiState: { status: "error", reason: "Target container is not a DOM element." } }, "*");
      win.document.getElementById("ct-root")!.innerHTML = "<button>content</button>";
      await Promise.resolve();
      expect(send).toHaveBeenLastCalledWith({ __ctUiState: { status: "error", reason: "Target container is not a DOM element." } }, "*");
    });
  });
  it("observes rendered content without a timer", async () => {
    await fixture(async (win, send) => {
      win.document.getElementById("ct-root")!.innerHTML = "<button>content</button>";
      await new Promise<void>((resolve) => {
        const observer = new win.MutationObserver(() => { observer.disconnect(); resolve(); });
        observer.observe(win.document.body, { childList: true, subtree: true });
        win.document.getElementById("ct-root")!.append("ready");
      });
      expect(send).toHaveBeenLastCalledWith({ __ctUiState: { status: "ready", reason: undefined } }, "*");
    });
  });

  it("forces external anchors in plugin frames to open in a new tab while keeping #section in-frame and blocking javascript:", async () => {
    await fixture(async (win) => {
      win.document.getElementById("ct-root")!.innerHTML = [
        '<a id="ext" href="https://example.com/plugin">External</a>',
        '<a id="bare" href="example.com/docs">Bare</a>',
        '<a id="sec" href="#section-1" target="_blank">Section</a>',
        '<a id="js" href="javascript:alert(1)">Bad</a>',
      ].join("");
      const ext = win.document.getElementById("ext")!;
      const bare = win.document.getElementById("bare")!;
      const sec = win.document.getElementById("sec")!;
      const js = win.document.getElementById("js")!;

      const extEv = new win.MouseEvent("click", { bubbles: true, cancelable: true });
      ext.dispatchEvent(extEv);
      expect(extEv.defaultPrevented).toBe(false);
      expect(ext.getAttribute("target")).toBe("_blank");
      expect(ext.getAttribute("rel")).toBe("noopener noreferrer");

      const bareEv = new win.MouseEvent("click", { bubbles: true, cancelable: true });
      bare.dispatchEvent(bareEv);
      expect(bareEv.defaultPrevented).toBe(false);
      expect(bare.getAttribute("href")).toBe("https://example.com/docs");
      expect(bare.getAttribute("target")).toBe("_blank");

      const secEv = new win.MouseEvent("click", { bubbles: true, cancelable: true });
      sec.dispatchEvent(secEv);
      expect(secEv.defaultPrevented).toBe(false);
      expect(sec.getAttribute("target")).toBeNull();

      const jsEv = new win.MouseEvent("click", { bubbles: true, cancelable: true });
      js.dispatchEvent(jsEv);
      expect(jsEv.defaultPrevented).toBe(true);
    });
  });
});
