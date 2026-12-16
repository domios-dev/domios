import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Window } from "happy-dom";

const BRIDGE_JS_PATH = resolve(
  import.meta.dirname,
  "../../../src-tauri/crates/codeterm-service-core/src/service/workspace_apps/app_server/bridge.js",
);
const BRIDGE_SOURCE = readFileSync(BRIDGE_JS_PATH, "utf8");

async function withBridgeWindow(run: (win: Window) => void | Promise<void>) {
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
  win.open = () => null;
  win.document.body.innerHTML = '<main id="app"></main>';
  win.eval(BRIDGE_SOURCE);
  try {
    await run(win);
  } finally {
    await win.happyDOM.close();
  }
}

await withBridgeWindow((win) => {
  const app = win.document.getElementById("app")!;
  app.innerHTML = [
    '<a id="ext" href="https://other.example/ws-app">External</a>',
    '<a id="ext-self" href="https://other.example/self" target="_self" rel="external">External self</a>',
    '<a id="mail" href="mailto:owner@example.com">Mail</a>',
    '<a id="tel" href="tel:+15551234567">Call</a>',
    '<a id="same-rel" href="/settings">Same rel</a>',
    '<a id="same-abs" href="http://app-test.localhost:17697/other">Same abs</a>',
    '<a id="hash" href="#section-2">Section</a>',
    '<a id="dl" href="https://other.example/data.csv" download="data.csv">Download</a>',
    '<a id="prevented-anchor" href="https://other.example/custom">Custom</a>',
    '<a id="prevented-doc" href="https://other.example/doc-custom">Doc custom</a>',
    '<a id="prevented-win" href="https://other.example/win-custom">Win custom</a>',
  ].join("");

  const click = (el: NonNullable<ReturnType<Window["document"]["getElementById"]>>) => {
    const ev = new win.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
    el.dispatchEvent(ev);
    return ev;
  };

  // Cross-origin without target -> upgraded to _blank + noopener noreferrer without blocking native navigation.
  const ext = win.document.getElementById("ext")!;
  const extEv = click(ext);
  assert.equal(extEv.defaultPrevented, false);
  assert.equal(ext.getAttribute("target"), "_blank");
  assert.equal(ext.getAttribute("rel"), "noopener noreferrer");

  // Cross-origin with target="_self" and existing rel -> upgraded to _blank while preserving existing rel token.
  const extSelf = win.document.getElementById("ext-self")!;
  const extSelfEv = click(extSelf);
  assert.equal(extSelfEv.defaultPrevented, false);
  assert.equal(extSelf.getAttribute("target"), "_blank");
  assert.equal(extSelf.getAttribute("rel"), "external noopener noreferrer");

  // mailto: and tel: open outside without replacing the frame.
  for (const id of ["mail", "tel"]) {
    const el = win.document.getElementById(id)!;
    const ev = click(el);
    assert.equal(ev.defaultPrevented, false, id);
    assert.equal(el.getAttribute("target"), "_blank", id);
    assert.equal(el.getAttribute("rel"), "noopener noreferrer", id);
  }

  // Same-origin links, #section links, and downloads stay untouched.
  for (const id of ["same-rel", "same-abs", "hash", "dl"]) {
    const el = win.document.getElementById(id)!;
    const ev = click(el);
    assert.equal(ev.defaultPrevented, false, id);
    assert.equal(el.getAttribute("target"), null, `${id} must keep default same-frame/download behavior`);
    assert.equal(el.getAttribute("rel"), null, id);
  }

  // App's own click handler calling preventDefault() on anchor wins without mutating target.
  const preventedAnchor = win.document.getElementById("prevented-anchor")!;
  preventedAnchor.addEventListener("click", (ev) => ev.preventDefault());
  const paEv = click(preventedAnchor);
  assert.equal(paEv.defaultPrevented, true);
  assert.equal(preventedAnchor.getAttribute("target"), null);

  // App's own click handler calling preventDefault() on document wins without mutating target.
  const preventedDoc = win.document.getElementById("prevented-doc")!;
  win.document.addEventListener("click", (ev) => {
    if (ev.target === preventedDoc) ev.preventDefault();
  });
  const pdEv = click(preventedDoc);
  assert.equal(pdEv.defaultPrevented, true);
  assert.equal(preventedDoc.getAttribute("target"), null);

  // Even a later window-level click handler calling preventDefault() prevents navigation.
  const preventedWin = win.document.getElementById("prevented-win")!;
  win.addEventListener("click", (ev) => {
    if (ev.target === preventedWin) ev.preventDefault();
  });
  const pwEv = click(preventedWin);
  assert.equal(pwEv.defaultPrevented, true);
});

console.log("workspaceAppBridgeLinks: passed");
