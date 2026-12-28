import { describe, expect, it } from "vitest";
import { remoteChatOpenFailure, remoteChatOpenNotice } from "./remoteChatOpenNotice";

describe("opening a remote chat", () => {
  const online = { viewerWorkspace: true, peer: true, availability: "online", session: true };
  it("explains each refusal and permits a live session", () => {
    expect(remoteChatOpenFailure(online)).toBeNull();
    expect(remoteChatOpenFailure({ ...online, viewerWorkspace: false })).toBe("general");
    expect(remoteChatOpenFailure({ ...online, availability: "offline" })).toBe("offline");
    expect(remoteChatOpenFailure({ ...online, peer: false })).toBe("offline");
    expect(remoteChatOpenFailure({ ...online, cached: true })).toBe("cached");
    expect(remoteChatOpenFailure({ ...online, session: false })).toBe("unavailable");
  });
  it("uses one existing informational notice per target, with no detail box", () => {
    const notice = remoteChatOpenNotice("mesh:peer/tab", "general");
    expect(notice.kind).toBe("toast");
    expect(notice.severity).toBe("Info");
    expect(notice.title).toContain("Settings");
    expect(notice.detail).toBeUndefined();
    expect(remoteChatOpenNotice("mesh:peer/tab", "offline").id).toBe(notice.id);
  });
});
