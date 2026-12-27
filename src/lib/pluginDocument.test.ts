// @vitest-environment-options {"happyDOM":{"settings":{"disableJavaScriptFileLoading":true,"disableCSSFileLoading":true}}}
import { TestViewPort } from "./pluginViewChannel.testSupport";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Window } from "happy-dom";
import { loadPluginDocument, materializePluginDocument, MAX_PLUGIN_DOCUMENT_BYTES, pluginAssetPath } from "./pluginDocument";
import { DEFAULT_LOCALE, setLocaleRuntime } from "../i18n";
import { createTransportClient } from "./transportClient";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const origin = "http://127.0.0.1:7690";
const path = "/api/plugins/example/ui/index.html?surface=board&instance=own&tab=tab-1";
const policy = "default-src 'none'; script-src 'nonce-fixture'; style-src 'unsafe-inline'; img-src blob: data:; font-src blob: data:; connect-src 'none'; base-uri 'none'; form-action 'none'";

const registrationSnapshot = (registration = "e".repeat(64)) => JSON.stringify({registration, scope:{
  surface:"board",instance:"own",tab:"tab-1",owner:"owner",workspace:"workspace",team:null,providerRegistration:"opaque-provider-registration",
}});

let parserWindow: Window;
beforeEach(() => {
  parserWindow = new Window({ settings: { disableJavaScriptFileLoading: true, disableCSSFileLoading: true, handleDisabledFileLoadingAsSuccess: true } });
  vi.stubGlobal("DOMParser", parserWindow.DOMParser);
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await parserWindow.close();
});

function resourceMarkup(html: string): string {
  const document = new DOMParser().parseFromString(html, "text/html");
  document.querySelector('meta[http-equiv="Content-Security-Policy"]')?.remove();
  document.querySelector("[data-plugin-ui-monitor]")?.remove();
  return document.documentElement.outerHTML;
}

function fixture(assetStatus = 200) {
  const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (input) => {
    const pathname = new URL(String(input)).pathname;
    if (pathname.endsWith("index.html")) return new Response('<html><head><style nonce="fixture">body{background:url(./icon.svg)}</style></head><body><img src="./icon.svg"><script nonce="fixture" src="./app.js"></script></body></html>', {
      headers: { "Content-Type": "text/html", "Content-Security-Policy": policy, "X-Domios-Plugin-View-Registration": registrationSnapshot(), "X-Domios-Plugin-View-Document": crypto.randomUUID().replaceAll("-", ""), "X-Domios-Plugin-View-Frame": "d".repeat(64) },
    });
    if (pathname.endsWith("app.js")) return new Response("window.test=1", { status: assetStatus, headers: { "Content-Type": "text/javascript" } });
    return new Response("<svg></svg>", { headers: { "Content-Type": "image/svg+xml" } });
  });
  const client = createTransportClient({ origin, token: "secret-fixture", fetch });
  return { fetch, client };
}

describe("authenticated plugin document", () => {
  it("keeps inline and fetched scripts in order, preserves modules, and escapes script closing markup", async () => {
    const raw = '<html><head><script nonce="fixture">window.first=1</script></head><body><script nonce="fixture" src="./classic.js" defer></script><script nonce="fixture" type="module" src="./module.js"></script></body></html>';
    const assets = new Map([
      ["/api/plugins/example/ui/classic.js", 'window.second="</script><div>not markup</div>"'],
      ["/api/plugins/example/ui/module.js", "export const third = await Promise.resolve(3);"],
    ]);
    const html = await materializePluginDocument(raw, policy, path, origin, async (path) => ({
      bytes: new TextEncoder().encode(assets.get(path)!), mime: "text/javascript",
    }));
    const document = new DOMParser().parseFromString(html, "text/html");
    const scripts = [...document.querySelectorAll("script:not([data-plugin-ui-monitor])")];
    expect(scripts.map((script) => script.textContent)).toEqual([
      "window.first=1", 'window.second="<\\/script><div>not markup</div>"', "export const third = await Promise.resolve(3);",
    ]);
    expect(scripts.map((script) => script.getAttribute("nonce"))).toEqual(["fixture", "fixture", "fixture"]);
    expect(scripts.map((script) => script.getAttribute("type"))).toEqual([null, null, "module"]);
    expect(document.querySelectorAll("script[src],div").length).toBe(0);
  });

  it.each([
    'import "./chunk.js";', 'export { value } from "./chunk.js";', 'import("./chunk.js");', 'import(chunk);', "console.log(import.meta.url);",
  ])("rejects module dependency semantics that cannot be kept in srcDoc: %s", async (source) => {
    const raw = '<script nonce="fixture" type="module" src="./module.js"></script>';
    await expect(materializePluginDocument(raw, policy, path, origin, async () => ({
      bytes: new TextEncoder().encode(source), mime: "text/javascript",
    }))).rejects.toThrow("self-contained");
  });

  it("does not confuse import text inside strings or comments with chunk dependencies", async () => {
    const raw = '<script nonce="fixture">const text = "import(whatever)"; /* import "./chunk.js" */</script>';
    await expect(materializePluginDocument(raw, policy, path, origin, vi.fn())).resolves.toContain('"import(whatever)"');
  });

  it("preserves mixed-case closing-tag strings and escapes HTML parser comment transitions", async () => {
    const raw = '<script nonce="fixture" src="./app.js"></script>';
    const read = async (source: string) => ({ bytes: new TextEncoder().encode(source), mime: "text/javascript" });
    const html = await materializePluginDocument(raw, policy, path, origin, async () => read('const text="</ScRiPt>";'));
    expect(new DOMParser().parseFromString(html, "text/html").querySelector("script:not([data-plugin-ui-monitor])")?.textContent).toBe('const text="<\\/ScRiPt>";');
    const comments = await materializePluginDocument(raw, policy, path, origin, async () => read('const text="<!--<script>"; const pattern=/<!--/;'));
    expect(new DOMParser().parseFromString(comments, "text/html").querySelector("script:not([data-plugin-ui-monitor])")?.textContent).toBe('const text="\\x3c!--<script>"; const pattern=/\\x3c!--/;');
  });

  it.each(['<script src="./app.js"></script>', '<script nonce="wrong" src="./app.js"></script>'])("rejects scripts without the response nonce", async (raw) => {
    const read = vi.fn();
    await expect(materializePluginDocument(raw, policy, path, origin, read)).rejects.toThrow("nonce");
    expect(read).not.toHaveBeenCalled();
  });

  it("inlines linked CSS and materializes its font and image URLs without network sources", async () => {
    const raw = '<link rel="stylesheet" href="./nested/style.css">';
    const read = vi.fn(async (path: string) => path.endsWith(".css")
      ? { bytes: new TextEncoder().encode('@font-face{src:url(./font.woff2)}body{background:url(../icon.svg)}'), mime: "text/css" }
      : { bytes: new Uint8Array([1, 2, 3]), mime: path.endsWith(".woff2") ? "font/woff2" : "image/svg+xml" });
    const html = await materializePluginDocument(raw, policy, path, origin, read);
    expect(html).toContain("data:font/woff2;base64,AQID");
    expect(html).toContain("data:image/svg+xml;base64,AQID");
    expect(resourceMarkup(html)).not.toContain("blob:");
    expect(new DOMParser().parseFromString(html, "text/html").querySelector("link")).toBeNull();
    expect(read.mock.calls.map(([path]) => path)).toEqual([
      "/api/plugins/example/ui/nested/style.css", "/api/plugins/example/ui/nested/font.woff2", "/api/plugins/example/ui/icon.svg",
    ]);
  });

  it("rejects oversized inputs and data URL expansion beyond the document size bound", async () => {
    await expect(materializePluginDocument("x".repeat(MAX_PLUGIN_DOCUMENT_BYTES + 1), policy, path, origin, vi.fn())).rejects.toThrow("8 MiB");
    await expect(materializePluginDocument('<img src="./huge.png">', policy, path, origin, async () => ({
      bytes: new Uint8Array(MAX_PLUGIN_DOCUMENT_BYTES * 0.8), mime: "image/png",
    }))).rejects.toThrow("8 MiB");
  });

  it.each(["analytics"])("keeps the real %s bundle's stylesheet authorized through srcDoc preparation", async (id) => {
    const directory = resolve("plugins", id, "ui");
    const raw = readFileSync(resolve(directory, "index.html"), "utf8").replaceAll("__CT_NONCE__", "fixture");
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (input) => {
      const filename = new URL(String(input)).pathname.split("/").pop()!;
      return new Response(filename === "index.html" ? raw : readFileSync(resolve(directory, filename), "utf8"), {
        headers: filename === "index.html"
          ? { "Content-Type": "text/html", "Content-Security-Policy": policy, "X-Domios-Plugin-View-Registration": registrationSnapshot(), "X-Domios-Plugin-View-Document": crypto.randomUUID().replaceAll("-", ""), "X-Domios-Plugin-View-Frame": "d".repeat(64) }
          : { "Content-Type": "text/javascript" },
      });
    });
    const client = createTransportClient({ origin, token: "fixture", fetch });
    const loaded = await loadPluginDocument(client, `/api/plugins/${id}/ui/index.html`, new AbortController().signal);
    const original = new DOMParser().parseFromString(raw, "text/html");
    const prepared = new DOMParser().parseFromString(loaded.html, "text/html");
    expect(prepared.querySelector("style")?.textContent).toBe(original.querySelector("style")?.textContent);
    expect(prepared.querySelectorAll("style").length).toBeGreaterThan(0);
    expect(prepared.querySelectorAll('link[rel="stylesheet"]').length).toBe(0);
    expect(prepared.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute("content")).toBe(policy);
    const script = prepared.querySelector("script:not([data-plugin-ui-monitor])")!;
    const source = readFileSync(resolve(directory, original.querySelector("script:not([data-plugin-ui-monitor])")!.getAttribute("src")!), "utf8");
    expect(script.hasAttribute("src")).toBe(false);
    expect(script.textContent).toBe(source.replace(/<!--/g, "\\x3c!--").replace(/<\/script/gi, (closing) => `<\\/${closing.slice(2)}`));
    expect(script.getAttribute("nonce")).toBe("fixture");
    expect(resourceMarkup(loaded.html)).not.toContain("blob:");
    expect(new TextEncoder().encode(loaded.html).byteLength).toBeLessThan(MAX_PLUGIN_DOCUMENT_BYTES);
    expect(fetch).toHaveBeenCalledTimes(2);
    loaded.dispose();
  });

  it("loads document and assets through bearer headers and materializes scripts and images", async () => {
    const f = fixture();
    const result = await loadPluginDocument(f.client, path, new AbortController().signal);
    const document = new DOMParser().parseFromString(result.html, "text/html");
    expect(document.querySelector("img")?.getAttribute("src")).toMatch(/^data:image\/svg\+xml;base64,/);
    expect(document.querySelector("script:not([data-plugin-ui-monitor])")?.hasAttribute("src")).toBe(false);
    expect(document.querySelector("script:not([data-plugin-ui-monitor])")?.textContent).toBe("window.test=1");
    expect(document.querySelector("style")?.textContent).toContain('url("data:image/svg+xml;base64,');
    expect(resourceMarkup(result.html)).not.toContain("blob:");
    expect(document.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute("content")).toBe(policy);
    expect(document.querySelector("script:not([data-plugin-ui-monitor])")?.getAttribute("nonce")).toBe("fixture");
    expect(document.querySelector("style")?.getAttribute("nonce")).toBe("fixture");
    for (const [url, init] of f.fetch.mock.calls) {
      expect(String(url)).not.toContain("secret-fixture");
      expect(new URL(String(url)).searchParams.has("token")).toBe(false);
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer secret-fixture");
      expect(init?.credentials).toBe("omit");
    }
    expect(result.html).not.toContain("secret-fixture");
    result.dispose();
    result.dispose();

  });
  it("confines asset URLs to the plugin UI directory and rejects token-bearing URLs", () => {
    expect(pluginAssetPath("./icon.svg", path, origin)).toBe("/api/plugins/example/ui/icon.svg");
    for (const reference of ["https://foreign.example/app.js", "/api/config", "../plugin.js", "./app.js?token=secret", "//foreign.example/app.js"]) {
      expect(() => pluginAssetPath(reference, path, origin)).toThrow();
    }
  });
  it.each([403, 503, 429])("reports asset HTTP %s instead of returning a partially materialized frame", async (status) => {
    const f = fixture(status);
    await expect(loadPluginDocument(f.client, path, new AbortController().signal)).rejects.toThrow(`HTTP ${status}`);

  });

  it("injects locale and escaped dictionary into plugin documents only when non-English locale is active", async () => {
    try {
      setLocaleRuntime(DEFAULT_LOCALE, null);
      const enHtml = await materializePluginDocument("<html><head></head><body></body></html>", policy, path, origin, vi.fn());
      const enMonitor = new DOMParser().parseFromString(enHtml, "text/html").querySelector("[data-plugin-ui-monitor]")?.textContent ?? "";
      expect(enMonitor).toContain('window.__ctLocale="en";');
      expect(enMonitor).not.toContain("window.__ctLocaleDict=");

      setLocaleRuntime("ru", {
        strings: { "Range": "Период", "Bad": "</script><!--" },
        plurals: {},
      });
      const ruHtml = await materializePluginDocument("<html><head></head><body></body></html>", policy, path, origin, vi.fn());
      const ruParsed = new DOMParser().parseFromString(ruHtml, "text/html");
      const ruMonitor = ruParsed.querySelector("[data-plugin-ui-monitor]")?.textContent ?? "";
      const ruLocale = ruParsed.querySelector("[data-plugin-ui-locale]")?.textContent ?? "";
      expect(ruMonitor).toContain('window.__ctLocale="ru";');
      expect(ruMonitor).not.toContain("window.__ctLocaleDict=");
      expect(ruLocale).toContain("window.__ctLocaleDict=");
      expect(ruLocale).toContain('"Range":"Период"');
      expect(ruLocale).not.toContain("</script>");
      expect(ruLocale).toContain("<\\/script>");
      expect(ruLocale).toContain("\\x3c!--");
    } finally {
      setLocaleRuntime(DEFAULT_LOCALE, null);
    }
  });
});


describe("scoped plugin media documents", () => {
  const frame = "a".repeat(64);
  const handle = "b".repeat(64);
  const scopedPolicy = policy + "; media-src 'none'";
  function mediaFixture(mediaUrl = `/api/plugins/example/media/${frame}/${handle}`, html = "<html><head></head><body><video></video></body></html>") {
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (_input, init) => {
      if (String(_input).endsWith("/view-frame/revoke")) return new Response(null, { status: 204 });
      if (init?.method === "POST") return Response.json({ handle, url: mediaUrl, content_type: "video/mp4", file_name: "clip.mp4", expires_in_seconds: 600 });
      return new Response(html, { headers: { "Content-Security-Policy": scopedPolicy, "X-Domios-Plugin-View-Registration": registrationSnapshot(frame), "X-Domios-Plugin-View-Document": crypto.randomUUID().replaceAll("-", ""), "X-Domios-Plugin-View-Frame": "d".repeat(64), "X-Domios-Plugin-Media-Frame": frame } });
    });
    return { fetch, client: createTransportClient({ origin, token: "owner-secret", fetch }) };
  }
  it("uses the same authenticated transport for desktop/web and scopes only media-src to this frame", async () => {
    const fixture = mediaFixture();
    const document = await loadPluginDocument(fixture.client, path, new AbortController().signal);
    expect(document.frameToken).toBe(frame);
    const policy = new DOMParser().parseFromString(document.html, "text/html").querySelector('meta[http-equiv="Content-Security-Policy"]')!.getAttribute("content")!;
    expect(policy).toContain(`media-src ${origin}/api/plugins/example/media/${frame}/ blob:`);
    expect(policy).toContain("connect-src 'none'");
    expect(policy).toContain(`img-src blob: data: ${origin}/api/plugins/example/media/${frame}/`);
    const imageDirective=policy.split(";").map(part=>part.trim()).find(part=>part.startsWith("img-src "))!;
    expect(imageDirective.split(/\s+/)).toEqual(["img-src","blob:","data:",`${origin}/api/plugins/example/media/${frame}/`]);
    expect(policy).not.toContain("media-src *");
    expect(document.html).not.toContain("owner-secret");
    const media = await document.media("job-output");
    expect(media.url).toBe(`${origin}/api/plugins/example/media/${frame}/${handle}`);
    const [url, init] = fixture.fetch.mock.calls.find(([, init]) => init?.method === "POST")!;
    expect(new URL(String(url)).pathname).toBe(`/api/plugins/example/media-register/${frame}`);
    expect(JSON.parse(init!.body as string)).toEqual({ id: "job-output",viewFrame:"d".repeat(64) });
    expect(new Headers(init!.headers).get("authorization")).toBe("Bearer owner-secret");
    document.dispose();
    document.dispose();
    await Promise.resolve();
    expect(fixture.fetch.mock.calls.filter(([url]) => String(url).endsWith("/view-frame/revoke"))).toHaveLength(1);
    await expect(document.media("job-output")).rejects.toThrow("unavailable");
  });
  it.each(["https://foreign.example/clip.mp4", `/api/plugins/other/media/${frame}/${handle}`, `/api/plugins/example/media/${"c".repeat(64)}/${handle}`])("rejects a returned URL outside this exact frame: %s", async (url) => {
    const fixture = mediaFixture(url);
    const document = await loadPluginDocument(fixture.client, path, new AbortController().signal);
    await expect(document.media("output")).rejects.toThrow("Invalid plugin media URL");
    document.dispose();
  });
  it("refuses scoped image delivery when either finite CSP directive is absent",async()=>{
    for(const invalidPolicy of [scopedPolicy.replace("img-src blob: data:;", ""),policy]){
      const fetch=vi.fn<typeof globalThis.fetch>().mockImplementation(async(input)=>String(input).endsWith("/view-frame/revoke")?new Response(null,{status:204}):new Response("<html></html>",{headers:{"Content-Security-Policy":invalidPolicy,"X-Domios-Plugin-View-Registration":registrationSnapshot(frame),"X-Domios-Plugin-View-Document":crypto.randomUUID().replaceAll("-",""),"X-Domios-Plugin-View-Frame":"d".repeat(64),"X-Domios-Plugin-Media-Frame":frame}}));
      await expect(loadPluginDocument(createTransportClient({origin,token:"owner",fetch}),path,new AbortController().signal)).rejects.toThrow("security policy missing");
    }
  });
  it("revokes the minted frame when materialization fails", async () => {
    const fixture = mediaFixture(undefined, '<script>untrusted()</script>');
    await expect(loadPluginDocument(fixture.client, path, new AbortController().signal)).rejects.toThrow("nonce");
    await Promise.resolve();
    expect(fixture.fetch.mock.calls.filter(([url]) => String(url).endsWith("/view-frame/revoke"))).toHaveLength(1);
  });
  it("does not offer registration when the document has no media capability", async () => {
    const fixture = createTransportClient({ origin, token: "secret", fetch: vi.fn(async () => new Response("<html></html>", { headers: { "Content-Security-Policy": policy, "X-Domios-Plugin-View-Registration": registrationSnapshot(), "X-Domios-Plugin-View-Document": crypto.randomUUID().replaceAll("-", ""), "X-Domios-Plugin-View-Frame": "d".repeat(64) } })) });
    const document = await loadPluginDocument(fixture, path, new AbortController().signal);
    expect(document.frameToken).toBeNull();
    await expect(document.media("output")).rejects.toThrow("unavailable");
    document.dispose();
  });
});

describe("host-private plugin view invocation", () => {
  it("binds backend calls to the originating loader lease without exposing it in HTML", async () => {
    const lease = "d".repeat(64);
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (_input,init) => {
      if (String(_input).endsWith("/view-frame/revoke")) return new Response(null,{status:204});
      if (init?.method === "POST") return Response.json({accepted:true});
      return new Response("<html><head></head><body></body></html>",{headers:{"Content-Security-Policy":policy,"X-Domios-Plugin-View-Registration": registrationSnapshot(), "X-Domios-Plugin-View-Document": crypto.randomUUID().replaceAll("-", ""), "X-Domios-Plugin-View-Frame":lease}});
    });
    const client = createTransportClient({origin,token:"owner-secret",fetch});
    const document = await loadPluginDocument(client,path,new AbortController().signal);
    expect(document.html).not.toContain(lease);
    const forged = {owner:"foreign",viewFrame:"forged",frame:"forged"};
    await document.invoke("read",forged);
    const [url,init] = fetch.mock.calls.find(([,init])=>init?.method==="POST")!;
    expect(new URL(String(url)).pathname).toBe("/api/plugins/view-call");
    expect(JSON.parse(String(init!.body))).toEqual({pluginId:"example",viewFrame:lease,method:"read",args:forged});
    document.dispose();
    await Promise.resolve();
    const disposal = fetch.mock.calls.find(([url]) => String(url).endsWith("/view-frame/revoke"))!;
    expect(String(disposal[0])).not.toContain(lease);
    expect(JSON.parse(String(disposal[1]!.body))).toEqual({pluginId:"example",registration:"e".repeat(64)});
    expect(fetch.mock.calls.every(([url]) => !String(url).includes(lease))).toBe(true);
    const calls=fetch.mock.calls.length;
    await expect(document.invoke("submit",{})).rejects.toThrow("unavailable");
    expect(fetch.mock.calls).toHaveLength(calls);
  });

  it("stamps host actions with this document's lease and registration, and refuses a reply after retirement", async () => {
    const lease = "d".repeat(64), registration = "e".repeat(64);
    const answer = deferredValue<Response>();
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (input) => {
      const endpoint = new URL(String(input)).pathname;
      if (endpoint.endsWith("/view-frame/revoke")) return new Response(null, { status: 204 });
      if (endpoint === "/api/plugins/view-host-action") return answer.promise;
      return new Response("<html><head></head><body></body></html>", { headers: {
        "Content-Security-Policy": policy, "X-Domios-Plugin-View-Registration": registrationSnapshot(registration),
        "X-Domios-Plugin-View-Document": "a".repeat(32), "X-Domios-Plugin-View-Frame": lease,
      } });
    });
    const document = await loadPluginDocument(createTransportClient({ origin, token: "owner", fetch }), path, new AbortController().signal);
    const pending = document.hostRequest("/api/plugins/view-host-action", { body: JSON.stringify({ pluginId: "example", action: "copyText" }), headers: { "Content-Type": "application/json" } });
    await vi.waitFor(() => expect(fetch.mock.calls.some(([url]) => String(url).endsWith("/view-host-action"))).toBe(true));
    const [, init] = fetch.mock.calls.find(([url]) => String(url).endsWith("/view-host-action"))!;
    const headers = new Headers(init!.headers);
    expect(headers.get("x-domios-plugin-view-frame")).toBe(lease);
    expect(headers.get("x-domios-plugin-media-frame")).toBe(registration);
    expect(String(init!.body)).not.toContain(lease);
    // The native load retires this lease before the daemon answers: the reply never reaches the caller.
    document.channel.observeLoad();
    answer.resolve(Response.json({ ok: true }));
    await expect(pending).rejects.toThrow("unavailable");
    // Only the three host-action routes are reachable, and none without a current lease.
    await expect(document.hostRequest("/api/plugins/view-call" as never, { body: "{}" })).rejects.toThrow("unavailable");
    await expect(document.hostRequest("/api/plugins/view-host-action", { body: "{}" })).rejects.toThrow("unavailable");
    document.dispose();
  });

  it("refuses documents without a private registration", async () => {
    const client=createTransportClient({origin,token:"owner",fetch:vi.fn(async()=>new Response("<html></html>",{headers:{"Content-Security-Policy":policy}}))});
    await expect(loadPluginDocument(client,path,new AbortController().signal)).rejects.toThrow("registration missing");
  });
});

it("retires backend media/lease on every native load and remints only after original-port proof", async () => {
  const registration="e".repeat(64), original="d".repeat(64), fresh="f".repeat(64);
  let liveLease:string|null=original;
  let registrations=0;
  const fetch=vi.fn<typeof globalThis.fetch>().mockImplementation(async(input,init)=>{
    const endpoint=new URL(String(input)).pathname;
    if(endpoint.endsWith("/view-frame/revoke")) {
      expect(JSON.parse(String(init?.body))).toEqual({pluginId:"example",registration});
      liveLease=null;return new Response(null,{status:204});
    }
    if(endpoint.endsWith("/view-frame/register")) {
      expect(liveLease).toBeNull();registrations++;
      expect(JSON.parse(String(init?.body))).toEqual({pluginId:"example",...JSON.parse(registrationSnapshot(registration))});
      liveLease=fresh;return Response.json({viewLease:fresh});
    }
    if(endpoint.endsWith("/view-call")) {
      expect(JSON.parse(String(init?.body)).viewFrame).toBe(liveLease);
      return Response.json({read:true});
    }
    return new Response("<html><head></head><body><video></video></body></html>",{headers:{
      "Content-Security-Policy":policy+"; media-src 'none'","X-Domios-Plugin-View-Frame":original,
      "X-Domios-Plugin-View-Document":"a".repeat(32),"X-Domios-Plugin-Media-Frame":registration,
      "X-Domios-Plugin-View-Registration":registrationSnapshot(registration),
    }});
  });
  const document=await loadPluginDocument(createTransportClient({origin,token:"owner",fetch}),path,new AbortController().signal);
  const port=new TestViewPort();let challengeReady!:()=>void;
  const post=port.postMessage.bind(port);
  port.postMessage=(message)=>{post(message);if(message.__ctChallenge!=null)challengeReady();};
  const firstChallenge=new Promise<void>(resolve=>{challengeReady=resolve;});
  let ready!:()=>void;const proven=new Promise<void>(resolve=>{ready=resolve;});
  document.channel.bind(window,()=>({shown:false,frameFocused:false,activated:false,generation:0}));
  document.channel.subscribe(vi.fn(),ready,vi.fn());document.channel.accept(window,port.port);
  await firstChallenge;
  expect(liveLease).toBeNull();expect(registrations).toBe(0);
  port.prove();await proven;expect(liveLease).toBe(fresh);expect(registrations).toBe(1);
  await expect(document.invoke("read",{})).resolves.toEqual({read:true});
  const nextChallenge=new Promise<void>(resolve=>{challengeReady=resolve;});
  document.channel.observeLoad();await nextChallenge;
  expect(liveLease).toBeNull();expect(registrations).toBe(1);
  // A replacement cannot answer the original endpoint: nothing is reactivated.
  document.dispose();
});

function deferredValue<T>() {
  let resolve!: (value:T)=>void;
  const promise=new Promise<T>(done=>{resolve=done;});
  return {promise,resolve};
}
it("rejects a media response after native retirement before another proof remints a lease",async()=>{
  const frame="a".repeat(64),handle="b".repeat(64);const started=deferredValue<void>();const response=deferredValue<Response>();
  const fetch=vi.fn<typeof globalThis.fetch>().mockImplementation(async(input,init)=>{
    const endpoint=new URL(String(input)).pathname;
    if(endpoint.endsWith("/view-frame/revoke"))return new Response(null,{status:204});
    if(endpoint.includes("/media-register/")){expect(JSON.parse(String(init?.body)).viewFrame).toBe("d".repeat(64));started.resolve();return response.promise;}
    return new Response("<html><head></head><body></body></html>",{headers:{"Content-Security-Policy":policy+"; media-src 'none'","X-Domios-Plugin-View-Registration":registrationSnapshot(frame),"X-Domios-Plugin-View-Document":crypto.randomUUID().replaceAll("-",""),"X-Domios-Plugin-View-Frame":"d".repeat(64),"X-Domios-Plugin-Media-Frame":frame}});
  });
  const document=await loadPluginDocument(createTransportClient({origin,token:"owner",fetch}),path,new AbortController().signal);const pending=document.media("output");await started.promise;
  document.channel.observeLoad();response.resolve(Response.json({handle,url:`/api/plugins/example/media/${frame}/${handle}`,content_type:"video/mp4",file_name:"clip.mp4",expires_in_seconds:600}));
  await expect(pending).rejects.toThrow("unavailable");await expect(document.media("output")).rejects.toThrow("unavailable");expect(fetch.mock.calls.filter(([url])=>String(url).includes("/media-register/"))).toHaveLength(1);document.dispose();
});
it("does not publish a stale registration response after a newer native retirement",async()=>{
  const frame="e".repeat(64);const registering=deferredValue<void>(),retiredAgain=deferredValue<void>(),challenge=deferredValue<void>();const registration=deferredValue<Response>();let revokes=0;
  const fetch=vi.fn<typeof globalThis.fetch>().mockImplementation(async(input)=>{
    const endpoint=new URL(String(input)).pathname;
    if(endpoint.endsWith("/view-frame/revoke")){if(++revokes===2)retiredAgain.resolve();return new Response(null,{status:204});}
    if(endpoint.endsWith("/view-frame/register")){registering.resolve();return registration.promise;}
    if(endpoint.endsWith("/view-call"))throw new Error("retired lease was reused");
    return new Response("<html><head></head><body></body></html>",{headers:{"Content-Security-Policy":policy+"; media-src 'none'","X-Domios-Plugin-View-Registration":registrationSnapshot(frame),"X-Domios-Plugin-View-Document":crypto.randomUUID().replaceAll("-",""),"X-Domios-Plugin-View-Frame":"d".repeat(64),"X-Domios-Plugin-Media-Frame":frame}});
  });
  const document=await loadPluginDocument(createTransportClient({origin,token:"owner",fetch}),path,new AbortController().signal);const port=new TestViewPort();const post=port.postMessage.bind(port);port.postMessage=message=>{post(message);if(message.__ctChallenge!=null)challenge.resolve();};
  document.channel.bind(window,()=>({shown:true,frameFocused:true,activated:false,generation:1}));document.channel.subscribe(vi.fn(),vi.fn(),vi.fn());document.channel.accept(window,port.port);await challenge.promise;port.prove();await registering.promise;
  document.channel.observeLoad();registration.resolve(Response.json({viewLease:"f".repeat(64)}));await retiredAgain.promise;
  await expect(document.invoke("read",{})).rejects.toThrow("unavailable");await expect(document.media("output")).rejects.toThrow("unavailable");expect(fetch.mock.calls.filter(([url])=>String(url).endsWith("/view-call"))).toHaveLength(0);document.dispose();
});

it("emits the plugin UI monitor script before the Russian locale script without adding an extra script in EN", async () => {
  const sampleHtml = '<!doctype html><html><head><script nonce="fixture">console.log("app")</script></head><body><div id="root"></div></body></html>';
  const noAsset = async () => { throw new Error("unexpected asset"); };
  try {
    setLocaleRuntime(DEFAULT_LOCALE, null);
    const enHtml = await materializePluginDocument(sampleHtml, policy, path, origin, noAsset);
    const enDoc = new DOMParser().parseFromString(enHtml, "text/html");
    const enMonitor = enDoc.querySelector("script[data-plugin-ui-monitor]");
    expect(enMonitor).not.toBeNull();
    expect(enDoc.querySelector("script[data-plugin-ui-locale]")).toBeNull();
    expect(enMonitor!.textContent).toContain('window.__ctLocale="en";');

    setLocaleRuntime("ru", { strings: { Analytics: "Аналитика" }, plurals: {} });
    const ruHtml = await materializePluginDocument(sampleHtml, policy, path, origin, noAsset);
    const ruDoc = new DOMParser().parseFromString(ruHtml, "text/html");
    const ruMonitor = ruDoc.querySelector("script[data-plugin-ui-monitor]");
    const ruLocale = ruDoc.querySelector("script[data-plugin-ui-locale]");
    expect(ruMonitor).not.toBeNull();
    expect(ruLocale).not.toBeNull();
    expect(ruLocale!.textContent).toContain("__ctLocaleDict");
    expect(ruMonitor!.textContent!.replace('window.__ctLocale="ru";', 'window.__ctLocale="en";')).toBe(enMonitor!.textContent);
    // Monitor must precede the locale dictionary payload so error listener timing matches EN.
    const scripts: Element[] = Array.from(ruDoc.querySelectorAll("script"));
    expect(scripts.indexOf(ruMonitor!)).toBeLessThan(scripts.indexOf(ruLocale!));
  } finally {
    setLocaleRuntime(DEFAULT_LOCALE, null);
  }
});
