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

  it("opens trusted external anchors via window.open while honoring preventDefault, keeping #section in-frame, and blocking javascript:", async () => {
    await fixture(async (win) => {
      const opened: Array<[string, string | undefined, string | undefined]> = [];
      win.open = ((url?: string | URL, target?: string, features?: string) => {
        opened.push([String(url ?? ""), target, features]);
        return null;
      }) as typeof win.open;
      win.document.getElementById("ct-root")!.innerHTML = [
        '<a id="ext" href="https://example.com/plugin" target="_blank" rel="noopener noreferrer">External</a>',
        '<a id="bare" href="example.com/docs">Bare</a>',
        '<a id="mail" href="mailto:owner@example.com" target="_blank">Mail</a>',
        '<a id="sec" href="#section-1" target="_blank">Section</a>',
        '<a id="prevented" href="https://example.com/custom">Custom</a>',
        '<a id="js" href="javascript:alert(1)">Bad</a>',
      ].join("");
      const ext = win.document.getElementById("ext")!;
      const bare = win.document.getElementById("bare")!;
      const mail = win.document.getElementById("mail")!;
      const sec = win.document.getElementById("sec")!;
      const prevented = win.document.getElementById("prevented")!;
      const js = win.document.getElementById("js")!;

      const trustedClick = (
        el: NonNullable<ReturnType<Window["document"]["getElementById"]>>,
        type: "click" | "auxclick" = "click",
        button = type === "auxclick" ? 1 : 0,
      ) => {
        const ev = new win.MouseEvent(type, { bubbles: true, cancelable: true, button });
        Object.defineProperty(ev, "isTrusted", { value: true });
        el.dispatchEvent(ev);
        return ev;
      };

      const extEv = trustedClick(ext);
      expect(extEv.defaultPrevented).toBe(true);
      expect(opened).toEqual([["https://example.com/plugin", "_blank", "noopener,noreferrer"]]);

      opened.length = 0;
      const midEv = trustedClick(bare, "auxclick", 1);
      expect(midEv.defaultPrevented).toBe(true);
      expect(bare.getAttribute("href")).toBe("https://example.com/docs");
      expect(opened).toEqual([["https://example.com/docs", "_blank", "noopener,noreferrer"]]);

      // Untrusted click never calls our bridge window.open (defaultPrevented stays false).
      opened.length = 0;
      const untrustedEv = new win.MouseEvent("click", { bubbles: true, cancelable: true });
      ext.dispatchEvent(untrustedEv);
      expect(untrustedEv.defaultPrevented).toBe(false);
      expect(opened.some(([, , features]) => features === "noopener,noreferrer")).toBe(false);

      // Web host mailto removes target without opening a _blank tab; desktop host opens via window.open.
      opened.length = 0;
      const mailWebEv = trustedClick(mail);
      expect(mailWebEv.defaultPrevented).toBe(false);
      expect(mail.getAttribute("target")).toBeNull();
      expect(opened.some(([, target]) => target === "_blank")).toBe(false);

      opened.length = 0;
      (win as unknown as { __ctDesktopHost?: boolean }).__ctDesktopHost = true;
      const mailDeskEv = trustedClick(mail);
      expect(mailDeskEv.defaultPrevented).toBe(true);
      expect(opened).toEqual([["mailto:owner@example.com", "_blank", "noopener,noreferrer"]]);

      // Plugin's own preventDefault wins.
      opened.length = 0;
      prevented.addEventListener("click", (ev) => ev.preventDefault());
      const pEv = trustedClick(prevented);
      expect(pEv.defaultPrevented).toBe(true);
      expect(opened).toEqual([]);

      const secEv = trustedClick(sec);
      expect(secEv.defaultPrevented).toBe(false);
      expect(sec.getAttribute("target")).toBeNull();

      opened.length = 0;
      const jsEv = trustedClick(js);
      expect(jsEv.defaultPrevented).toBe(true);
      expect(opened).toEqual([]);
    });
  });
});
