// Counts the daemon reads the DEV page dispatches over the stream mux, by route and by tab, plus carrier bytes,
// without reloading or restarting anything. Never point it at prod.
//   node scripts/dev-perf/muxReads.mjs [--seconds 30] [--port 9223] [--route chat-send]
import { connectPage, sleep } from "./cdp.mjs";

const args = process.argv.slice(2);
const option = (name) => { const index = args.indexOf(name); return index >= 0 ? args[index + 1] : undefined; };
const seconds = Number(option("--seconds") ?? 30);
const route = option("--route") ?? "chat-send";
const page = await connectPage(option("--port") ? Number(option("--port")) : undefined);

const byRoute = new Map();
const byTab = new Map();
const carrierBytes = { carrier: 0, other: 0 };
const urls = new Map();
let preflights = 0;
const bump = (map, key) => map.set(key, (map.get(key) ?? 0) + 1);
page.on("Network.requestWillBeSent", ({ requestId, request }) => {
  urls.set(requestId, request.url);
  if (request.method === "OPTIONS") { preflights++; return; }
  const path = request.headers["x-domios-mux-path"]?.replace(/\?.*/, "");
  if (!path) return;
  const method = request.headers["x-domios-mux-method"] ?? "?";
  bump(byRoute, `${method} ${path.replace(/\/api\/tabs\/[^/]+/, "/api/tabs/:id")}`);
  const tab = path.match(/\/api\/tabs\/([^/]+)\/(.+)$/);
  if (tab && tab[2] === route) {
    const tabs = byTab.get(method) ?? new Map();
    byTab.set(method, tabs);
    bump(tabs, tab[1]);
  }
});
// The carrier stream opened before sampling, so its request id is the one this session never saw.
page.on("Network.dataReceived", ({ requestId, dataLength }) => {
  carrierBytes[urls.has(requestId) ? "other" : "carrier"] += dataLength;
});
await page.call("Network.enable", { maxPostDataSize: 0 });
await sleep(seconds * 1000);
await page.call("Network.disable");
page.close();

const sorted = (map) => [...map].sort((a, b) => b[1] - a[1]);
console.log(`window ${seconds}s`);
for (const [key, count] of sorted(byRoute).slice(0, 15)) console.log(`${String(count).padStart(6)} ${key}`);
for (const [method, tabs] of byTab) {
  const total = [...tabs.values()].reduce((sum, count) => sum + count, 0);
  console.log(`${method} ${route}: ${total} (${sorted(tabs).map(([tab, count]) => `${tab}=${count}`).join(" ")})`);
}
console.log(`CORS preflights: ${preflights}`);
console.log(`carrier bytes: ${carrierBytes.carrier}; other response bytes: ${carrierBytes.other}`);
