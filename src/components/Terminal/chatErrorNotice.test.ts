import { expect, it, vi } from "vitest";
import { createChatErrorNotice } from "./chatErrorNotice";

const ports = () => ({ upsertToast: vi.fn(), dismissToast: vi.fn(), report: vi.fn() });

it("reports once per failure episode to the dock, never as a toast, and allows a later failure", () => {
  const io = ports();
  const notice = createChatErrorNotice("own", io);
  notice.show("opaque"); notice.show("opaque");
  expect(io.report).toHaveBeenCalledTimes(1);
  expect(io.report.mock.calls[0][0]).toMatchObject({ raw: "opaque" });
  expect(io.upsertToast).not.toHaveBeenCalled();
  notice.dismiss(); notice.show("opaque");
  expect(io.report).toHaveBeenCalledTimes(3);
});

it("recovery clears only its chat and never reports a new failure", () => {
  const io = ports();
  const notice = createChatErrorNotice("other", io);
  notice.show("opaque"); notice.recover(); notice.recover();
  expect(io.dismissToast.mock.calls).toEqual([["chat-error:other"]]);
  expect(io.report.mock.calls.slice(1)).toEqual([[null]]);
});
