import { describe, expect, it, vi } from "vitest";
import { requestTabClose } from "./requestTabClose";

describe("requestTabClose", () => {
  it("shows server-provided background-work confirmation message before retrying with force", async () => {
    const calls: Array<{ command: string; args: Record<string, unknown> }> = [];
    const invoke = async <T,>(command: string, args: Record<string, unknown>): Promise<T> => {
      calls.push({ command, args });
      if (args.force === true) return { ok: true } as T;
      return {
        ok: false,
        confirmation_required: true,
        confirmation_message: "Background work is running in this tab. Close anyway?",
      } as T;
    };
    const previousConfirm = window.confirm;
    const confirmMock = vi.fn(() => true);
    window.confirm = confirmMock;
    try {
      const closed = await requestTabClose(invoke, "ws-1", "tab-bg");
      expect(closed).toBe(true);
      expect(confirmMock).toHaveBeenCalledWith(
        "Background work is running in this tab. Close anyway?",
      );
      expect(calls).toEqual([
        { command: "mux_close_tab", args: { workspaceId: "ws-1", tabId: "tab-bg" } },
        { command: "mux_close_tab", args: { workspaceId: "ws-1", tabId: "tab-bg", force: true } },
      ]);
    } finally {
      window.confirm = previousConfirm;
    }
  });

  it("keeps the lane confirmation fallback when no custom message is supplied", async () => {
    const invoke = async <T,>(_command: string, args: Record<string, unknown>): Promise<T> => {
      if (args.force === true) return { ok: true } as T;
      return { ok: false, confirmation_required: true } as T;
    };
    const previousConfirm = window.confirm;
    const confirmMock = vi.fn(() => false);
    window.confirm = confirmMock;
    try {
      const closed = await requestTabClose(invoke, "ws-1", "tab-worker");
      expect(closed).toBe(false);
      expect(confirmMock).toHaveBeenCalledWith("Close and keep the lane recoverable?");
    } finally {
      window.confirm = previousConfirm;
    }
  });
});
