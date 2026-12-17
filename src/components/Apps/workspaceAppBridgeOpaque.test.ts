import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Window } from "happy-dom";

const BRIDGE_JS_PATH = resolve(
  import.meta.dirname,
  "../../../src-tauri/crates/codeterm-service-core/src/service/workspace_apps/app_server/bridge.js",
);

const TICKET = "f".repeat(64);
const NONCE = "e".repeat(32);
const REMOTE_BRIDGE_SOURCE = readFileSync(BRIDGE_JS_PATH, "utf8")
  .replace("/*__DOMIOS_HOST_ORIGINS__*/[]", JSON.stringify(["http://127.0.0.1:7685"]))
  .replace("/*__DOMIOS_FRAME_NONCE__*/null", JSON.stringify(NONCE))
  .replace("/*__DOMIOS_FRAME_APP_ID__*/null", JSON.stringify("app_video"));

const win = new Window({
  url: `https://my-mac.tailnet.ts.net/app-frames/${TICKET}/index.html`,
  settings: {
    navigation: {
      disableMainFrameNavigation: true,
      disableChildFrameNavigation: true,
      disableChildPageNavigation: true,
    },
  },
});

try {
  // Simulate sandboxed opaque frame where origin is "null" and storage getters throw SecurityError.
  const securityError = () => {
    throw new DOMException("The document is sandboxed and lacks the 'allow-same-origin' flag.", "SecurityError");
  };
  Object.defineProperty(win, "origin", { configurable: true, get: () => "null" });
  Object.defineProperty(win, "localStorage", { configurable: true, get: securityError });
  Object.defineProperty(win, "sessionStorage", { configurable: true, get: securityError });
  Object.defineProperty(win, "indexedDB", { configurable: true, get: securityError });

  const parentPosts: Array<{ data: Record<string, unknown>; targetOrigin: string; ports: MessagePort[] }> = [];
  const fakeParent = {
    postMessage(data: Record<string, unknown>, targetOrigin: string, transfer?: Transferable[]) {
      parentPosts.push({ data, targetOrigin, ports: (transfer ?? []) as MessagePort[] });
    },
  };
  Object.defineProperty(win, "parent", { configurable: true, value: fakeParent });
  Object.defineProperty(win, "MessageChannel", { configurable: true, value: MessageChannel });

  const opened: Array<[string, string | undefined, string | undefined]> = [];
  win.open = ((url?: string | URL, target?: string, features?: string) => {
    opened.push([String(url ?? ""), target, features]);
    return null;
  }) as typeof win.open;

  win.document.body.innerHTML = [
    '<a id="in-app" href="./projects/1">In app</a>',
    '<a id="escape-root" href="/api/tabs">Escape root</a>',
    '<a id="ext" href="https://example.org/docs">External</a>',
  ].join("");

  win.eval(REMOTE_BRIDGE_SOURCE);

  // 1. appBasePath routes apiUrl() through /app-frames/<ticket>/ and appId never leaks the ticket.
  const domios = (win as unknown as { domios: Record<string, unknown> }).domios;
  assert.equal(domios.appId, "app_video");
  assert.equal(domios.appBasePath, `/app-frames/${TICKET}/`);
  assert.equal((domios.apiUrl as (rel: string) => string)("projects/demo"), `/app-frames/${TICKET}/api/projects/demo`);

  // 2. Opaque storage stand-ins work without throwing SecurityError.
  win.localStorage.setItem("theme", "dark");
  assert.equal(win.localStorage.getItem("theme"), "dark");
  assert.equal(win.localStorage.length, 1);
  assert.equal(win.localStorage.key(0), "theme");
  win.localStorage.removeItem("theme");
  assert.equal(win.localStorage.getItem("theme"), null);

  win.sessionStorage.setItem("draft", "v1");
  assert.equal(win.sessionStorage.getItem("draft"), "v1");
  win.sessionStorage.clear();
  assert.equal(win.sessionStorage.length, 0);

  // 3. In-memory indexedDB stand-in opens, upgrades, puts, and reads back cleanly.
  const idb = (win as unknown as { indexedDB: IDBFactory }).indexedDB;
  const idbValue = await new Promise<unknown>((resolveVal, rejectVal) => {
    const req = idb.open("video-cache", 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore("clips", { keyPath: "id" });
    };
    req.onerror = () => rejectVal(req.error);
    req.onsuccess = () => {
      const tx = req.result.transaction("clips", "readwrite");
      const store = tx.objectStore("clips");
      const putReq = store.put({ id: "c1", label: "Intro" });
      putReq.onsuccess = () => {
        const getReq = store.get("c1");
        getReq.onsuccess = () => resolveVal(getReq.result);
      };
    };
  });
  assert.deepEqual(idbValue, { id: "c1", label: "Intro" });

  // 4. Opaque bridge transfers a MessagePort with FRAME_NONCE targeted to the exact parent origin (never "*").
  assert.equal(parentPosts.length, 1);
  assert.equal(parentPosts[0].targetOrigin, "https://my-mac.tailnet.ts.net");
  assert.deepEqual(
    { ...parentPosts[0].data },
    {
      protocol: "domios.app/1",
      type: "domios:bridge-port",
      frameNonce: NONCE,
    },
  );
  assert.equal(parentPosts[0].ports.length, 1);

  const hostPort = parentPosts[0].ports[0];
  const fromApp: Array<Record<string, unknown>> = [];
  hostPort.onmessage = (ev) => fromApp.push(ev.data as Record<string, unknown>);
  hostPort.start();

  // Unauthenticated window messages are ignored in opaque mode; host->frame init arrives over the port.
  const spoofed = new win.MessageEvent("message", {
    origin: "http://127.0.0.1:7685",
    data: { protocol: "domios.app/1", type: "domios:init", title: "Spoofed" },
  });
  Object.defineProperty(spoofed, "source", { value: fakeParent });
  win.dispatchEvent(spoofed);
  assert.equal(domios.title, null);

  hostPort.postMessage({ protocol: "domios.app/1", type: "domios:init", appId: "app_video", title: "Video Studio" });
  (domios.ready as () => void)();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(domios.title, "Video Studio");
  assert.equal(fromApp.some((m) => m.type === "domios:ready"), true);
  hostPort.close();

  // 5. External links and links escaping /app-frames/<ticket>/ open via window.open; in-app links stay inside.
  const clickTrusted = (id: string) => {
    const el = win.document.getElementById(id)!;
    const ev = new win.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
    Object.defineProperty(ev, "isTrusted", { value: true });
    el.dispatchEvent(ev);
    return ev;
  };
  assert.equal(clickTrusted("in-app").defaultPrevented, false);
  assert.equal(opened.some(([, target]) => target === "_blank"), false);

  opened.length = 0;
  assert.equal(clickTrusted("ext").defaultPrevented, true);
  assert.deepEqual(opened, [["https://example.org/docs", "_blank", "noopener,noreferrer"]]);

  opened.length = 0;
  assert.equal(clickTrusted("escape-root").defaultPrevented, true);
  assert.deepEqual(opened, [["https://my-mac.tailnet.ts.net/api/tabs", "_blank", "noopener,noreferrer"]]);
} finally {
  await win.happyDOM.close();
}
