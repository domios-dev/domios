import { afterEach, expect, test, vi } from "vitest";
const send = vi.hoisted(() => vi.fn());
vi.mock("./daemonBootstrap", () => ({ baseDaemonTransport: () => ({ localJson: send }) }));
afterEach(() => { vi.resetModules(); send.mockReset(); });
test("connection recovery flushes retained loss and records no message content", async () => {
  send.mockRejectedValueOnce(new Error("offline")).mockResolvedValue({ ok: true });
  const { recordClientHealth } = await import("./clientJournal");
  recordClientHealth({ event: "connection-lost", elapsedMs: 0 });
  await send.mock.results[0].value.catch(() => {});
  let restored!: () => void;
  const flushed = new Promise<void>(resolve => { restored = resolve; });
  send.mockImplementation(async () => { if (send.mock.calls.length === 3) restored(); return { ok: true }; });
  recordClientHealth({ event: "connection-restored", elapsedMs: 2500 });
  await flushed;
  expect(send.mock.calls.slice(1).map(call => call[2])).toEqual([
    { event: "connection-lost", elapsedMs: 0 }, { event: "connection-restored", elapsedMs: 2500 },
  ]);
});
test("diagnostic flood is bounded", async () => {
  send.mockRejectedValue(new Error("offline"));
  const { recordClientHealth } = await import("./clientJournal");
  for (let i = 0; i < 1000; i++) recordClientHealth({ event: "preview-failed", elapsedMs: 1 });
  await send.mock.results[0].value.catch(() => {});
  expect(send).toHaveBeenCalledTimes(1);
});

test("render crashes bypass the health budget and send only bounded private-free frames and tab identity", async () => {
  send.mockResolvedValue({ ok: true });
  const { recordClientHealth } = await import("./clientJournal");
  const { rememberCrashTab, recordRenderCrash } = await import("./renderCrashJournal");
  const sentinel = "PRIVATE_SENTINEL";
  for (let i = 0; i < 40; i++) {
    recordClientHealth({ event: "preview-failed", elapsedMs: 0 });
    await send.mock.results[send.mock.results.length - 1].value;
  }
  const before = send.mock.calls.length;
  rememberCrashTab("tab-last");
  rememberCrashTab(null);
  const stack = `\n    at Bubble (https://${sentinel}.example/private/${sentinel}/main-AbCd.js?token=${sentinel}:195:739)\n    at div\n    at https://${sentinel}.example/private/main-AbCd.js?token=${sentinel}:714:34301\n${sentinel}\n`;
  recordRenderCrash("root", undefined, new Error(`Minified React error #185; ${sentinel}`), stack);
  expect(send.mock.calls.length).toBe(before + 1);
  const root = send.mock.calls[before][2];
  expect(root).toMatchObject({ event: "render-crash", tabId: "tab-last", crash: {
    scope: "root", tabIdentity: "last-known", code: "react-185", truncated: false,
    frames: [{ symbol: "Bubble", asset: "main-AbCd.js", line: 195, column: 739 }, { symbol: "div" },
      { symbol: "anonymous", asset: "main-AbCd.js", line: 714, column: 34301 }],
  } });
  recordRenderCrash("chat", "mesh:peer/tab-owned", new Error(sentinel), stack.repeat(200));
  const own = send.mock.calls[before + 1][2];
  expect(own).toMatchObject({ tabId: "mesh:peer/tab-owned", crash: { scope: "chat", tabIdentity: "owning", code: "render-error", truncated: true } });
  expect(new TextEncoder().encode(JSON.stringify(own)).length).toBeLessThan(16 * 1024);
  for (const body of [root, own]) {
    const encoded = JSON.stringify(body);
    expect(encoded).not.toContain(sentinel);
    expect(encoded).not.toContain("https:");
    expect(encoded).not.toContain("/private/");
    expect(encoded).not.toContain("token=");
  }
});
