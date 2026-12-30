import { act, useLayoutEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { expect, test, vi } from "vitest";
const send = vi.hoisted(() => vi.fn());
vi.mock("./daemonBootstrap", () => ({ baseDaemonTransport: () => ({ localJson: send }) }));

test("a caught render loop names its repeating writer without private props or unbounded history", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  send.mockResolvedValue({ ok: true });
  const { FrontendCrashBoundary } = await import("../components/FrontendCrashBoundary");
  const { ChatStateWriter, recordChatStateWrite, recordChatMountedState, recordChatLogicalState } = await import("./chatStateJournal");
  const sentinel = "PRIVATE_STATE_SENTINEL";
  for (let index = 0; index < 70; index++) recordChatStateWrite("loop-chat", ChatStateWriter.Mode, false);
  recordChatMountedState("loop-chat", 10, 30, 400, 2);
  recordChatLogicalState("loop-chat", true, true, true, true);
  function Repeater({ secret }: { secret: string }) {
    const [value, setValue] = useState(118);
    useLayoutEffect(() => {
      const next = value === 118 ? 121 : 118;
      recordChatStateWrite("loop-chat", ChatStateWriter.WindowSize, true, next);
      setValue(next);
    });
    return <p data-private={secret}>{value}</p>;
  }
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  const host = document.createElement("main"); document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<FrontendCrashBoundary scope="chat" tabId="loop-chat"><Repeater secret={sentinel} /></FrontendCrashBoundary>));
    const events = send.mock.calls.map(call => call[2]).filter(body => body.event === "render-crash");
    expect(events).toHaveLength(1);
    const body = events[0];
    expect(body.crash.code).toBe("react-185");
    expect(body.crash.chatState).toMatchObject({ duplicateIds: 2, mountedStart: 10, mountedEnd: 30, mountedTotal: 400,
      mode: "pinned", newer: true, hole: true, turnRunning: true });
    const counts = body.crash.chatState.counts as { writer: string; changed: number; unchanged: number }[];
    expect(counts.reduce((sum, count) => sum + count.changed + count.unchanged, 0)).toBe(60);
    expect(counts.find(count => count.writer === "window/size")?.changed).toBeGreaterThan(0);
    expect(body.crash.chatState.last).toEqual(Array.from({ length: 8 }, () => ({ writer: "window/size", changed: true })));
    expect(body.crash.chatState.alternating.writer).toBe("window/size");
    expect(new Set([body.crash.chatState.alternating.first, body.crash.chatState.alternating.second])).toEqual(new Set([118, 121]));
    const encoded = JSON.stringify(body);
    expect(encoded).not.toContain(sentinel);
    expect(encoded).not.toContain("secret");
    expect(new TextEncoder().encode(encoded).length).toBeLessThan(16 * 1024);
    expect(host.querySelector('[role="alert"]')).not.toBeNull();
  } finally {
    await act(async () => root.unmount()); host.remove(); errors.mockRestore();
  }
});
