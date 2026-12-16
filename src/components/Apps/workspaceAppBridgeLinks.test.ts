import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Window } from "happy-dom";

const BRIDGE_JS_PATH = resolve(
  import.meta.dirname,
  "../../../src-tauri/crates/codeterm-service-core/src/service/workspace_apps/app_server/bridge.js",
);
const BRIDGE_SOURCE = readFileSync(BRIDGE_JS_PATH, "utf8").replace(
  "/*__DOMIOS_HOST_ORIGINS__*/[]",
  JSON.stringify(["http://127.0.0.1:14997"]),
);

type OpenedCall = [string, string | undefined, string | undefined];

async function withBridgeWindow(run: (win: Window, opened: OpenedCall[]) => void | Promise<void>) {
  const win = new Window({
    url: "http://app-test.localhost:17697/apps/app_1/index.html",
    settings: {
      navigation: {
        disableMainFrameNavigation: true,
        disableChildFrameNavigation: true,
        disableChildPageNavigation: true,
      },
    },
  });
  const opened: OpenedCall[] = [];
  win.open = ((url?: string | URL, target?: string, features?: string) => {
    opened.push([String(url ?? ""), target, features]);
    return null;
  }) as typeof win.open;
  win.document.body.innerHTML = '<main id="app"></main>';
  win.eval(BRIDGE_SOURCE);
  try {
    await run(win, opened);
  } finally {
    await win.happyDOM.close();
  }
}

function dispatchClick(
  win: Window,
  el: NonNullable<ReturnType<Window["document"]["getElementById"]>>,
  options: { trusted?: boolean; type?: "click" | "auxclick"; button?: number } = {},
) {
  const { trusted = true, type = "click", button = type === "auxclick" ? 1 : 0 } = options;
  const ev = new win.MouseEvent(type, { bubbles: true, cancelable: true, button });
  Object.defineProperty(ev, "isTrusted", { value: trusted });
  el.dispatchEvent(ev);
  return ev;
}

await withBridgeWindow((win, opened) => {
  const app = win.document.getElementById("app")!;
  app.innerHTML = [
    '<a id="ext" href="https://other.example/ws-app">External</a>',
    '<a id="ext-blank" href="https://other.example/already-blank" target="_blank" rel="noopener noreferrer">Already blank</a>',
    '<a id="ext-self" href="https://other.example/self" target="_self" rel="external">External self</a>',
    '<a id="mail" href="mailto:owner@example.com" target="_blank">Mail</a>',
    '<a id="tel" href="tel:+15551234567" target="_blank">Call</a>',
    '<a id="same-rel" href="/settings">Same rel</a>',
    '<a id="same-abs" href="http://app-test.localhost:17697/other">Same abs</a>',
    '<a id="hash" href="#section-2">Section</a>',
    '<a id="dl" href="https://other.example/data.csv" download="data.csv">Download</a>',
    '<a id="prevented-anchor" href="https://other.example/custom">Custom</a>',
    '<a id="prevented-doc" href="https://other.example/doc-custom">Doc custom</a>',
  ].join("");

  // Trusted click on cross-origin without target -> preventDefault + synchronous window.open once.
  const ext = win.document.getElementById("ext")!;
  const extEv = dispatchClick(win, ext);
  assert.equal(extEv.defaultPrevented, true);
  assert.equal(ext.getAttribute("target"), "_blank");
  assert.equal(ext.getAttribute("rel"), "noopener noreferrer");
  assert.deepEqual(opened, [["https://other.example/ws-app", "_blank", "noopener,noreferrer"]]);

  // Trusted click on link that ALREADY has target="_blank" -> still calls window.open (needed on WebView2).
  opened.length = 0;
  const extBlank = win.document.getElementById("ext-blank")!;
  const blankEv = dispatchClick(win, extBlank);
  assert.equal(blankEv.defaultPrevented, true);
  assert.deepEqual(opened, [["https://other.example/already-blank", "_blank", "noopener,noreferrer"]]);

  // Trusted middle-click -> opens once.
  opened.length = 0;
  const midEv = dispatchClick(win, extBlank, { type: "auxclick", button: 1 });
  assert.equal(midEv.defaultPrevented, true);
  assert.deepEqual(opened, [["https://other.example/already-blank", "_blank", "noopener,noreferrer"]]);

  // Untrusted script click -> bridge must NOT call window.open (defaultPrevented stays false; target/rel upgraded).
  opened.length = 0;
  const extSelf = win.document.getElementById("ext-self")!;
  const untrustedEv = dispatchClick(win, extSelf, { trusted: false });
  assert.equal(untrustedEv.defaultPrevented, false);
  assert.equal(extSelf.getAttribute("target"), "_blank");
  assert.equal(extSelf.getAttribute("rel"), "external noopener noreferrer");
  assert.equal(opened.some(([, , features]) => features === "noopener,noreferrer"), false);

  // On web host (default isDesktop=false), mailto:/tel: remove target and never open a _blank popup tab.
  opened.length = 0;
  for (const id of ["mail", "tel"]) {
    const el = win.document.getElementById(id)!;
    const ev = dispatchClick(win, el);
    assert.equal(ev.defaultPrevented, false, id);
    assert.equal(el.getAttribute("target"), null, `${id} must not leave a blank tab on web`);
  }
  assert.equal(opened.some(([, target]) => target === "_blank"), false);

  // On desktop host (domios:init isDesktop=true), trusted mailto:/tel: call window.open so WebView2 on_new_window handles them.
  const initEvent = new win.MessageEvent("message", {
    origin: "http://127.0.0.1:14997",
    data: { protocol: "domios.app/1", type: "domios:init", appId: "app_1", isDesktop: true },
  });
  Object.defineProperty(initEvent, "source", { value: win.eval("window.parent") });
  win.dispatchEvent(initEvent);
  for (const [id, expectedUrl] of [["mail", "mailto:owner@example.com"], ["tel", "tel:+15551234567"]] as const) {
    opened.length = 0;
    const el = win.document.getElementById(id)!;
    const ev = dispatchClick(win, el);
    assert.equal(ev.defaultPrevented, true, id);
    assert.deepEqual(opened, [[expectedUrl, "_blank", "noopener,noreferrer"]]);
  }

  // Same-origin links, #section links, and downloads stay untouched (never opened as _blank).
  opened.length = 0;
  for (const id of ["same-rel", "same-abs", "hash", "dl"]) {
    const el = win.document.getElementById(id)!;
    const ev = dispatchClick(win, el);
    assert.equal(ev.defaultPrevented, false, id);
    assert.equal(el.getAttribute("target"), null, `${id} must keep default same-frame/download behavior`);
  }
  assert.equal(opened.some(([, target]) => target === "_blank"), false);

  // App's own click handler calling preventDefault() on anchor or document wins with zero window.open calls.
  opened.length = 0;
  const preventedAnchor = win.document.getElementById("prevented-anchor")!;
  preventedAnchor.addEventListener("click", (ev) => ev.preventDefault());
  const paEv = dispatchClick(win, preventedAnchor);
  assert.equal(paEv.defaultPrevented, true);
  assert.equal(preventedAnchor.getAttribute("target"), null);

  const preventedDoc = win.document.getElementById("prevented-doc")!;
  win.document.addEventListener("click", (ev) => {
    if (ev.target === preventedDoc) ev.preventDefault();
  });
  const pdEv = dispatchClick(win, preventedDoc);
  assert.equal(pdEv.defaultPrevented, true);
  assert.equal(preventedDoc.getAttribute("target"), null);
  assert.deepEqual(opened, []);
});

console.log("workspaceAppBridgeLinks: passed");
