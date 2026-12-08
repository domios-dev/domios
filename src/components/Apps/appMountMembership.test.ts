import { describe, expect, it } from "vitest";
import { unlistedAppFate } from "./appMountMembership";

describe("unlisted app membership", () => {
  it("keeps a floating or docked app mounted from its entry while a loaded feed lags", () => {
    expect(unlistedAppFate({ entryMode: "floating", remotePeer: false, absentFromLoadedFeed: true })).toEqual({
      keep: true,
      fromEntry: true,
    });
    expect(unlistedAppFate({ entryMode: "docked", remotePeer: false, absentFromLoadedFeed: false })).toEqual({
      keep: true,
      fromEntry: false,
    });
  });

  it("drops an app a loaded feed no longer lists when nothing places it", () => {
    expect(unlistedAppFate({ entryMode: "full", remotePeer: false, absentFromLoadedFeed: true })).toEqual({
      keep: false,
      reason: "closed-in-loaded-feed",
    });
    expect(unlistedAppFate({ entryMode: null, remotePeer: false, absentFromLoadedFeed: false })).toEqual({
      keep: false,
      reason: "no-window-entry",
    });
  });

  it("never lets this machine's feeds close a mesh peer's app", () => {
    expect(unlistedAppFate({ entryMode: "full", remotePeer: true, absentFromLoadedFeed: true })).toEqual({
      keep: true,
      fromEntry: false,
    });
  });
});
