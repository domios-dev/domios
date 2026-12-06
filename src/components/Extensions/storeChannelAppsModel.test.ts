import { describe, expect, test } from "vitest";
import type { AvailableChannelApp } from "../../lib/workspaceAppsTypes";
import {
  channelAppRequiresConsentReview,
  filterAvailableChannelApps,
  resolveChannelCatalogNotice,
} from "./storeChannelAppsModel";

const STATIC_APP: AvailableChannelApp = {
  slug: "quick-notes",
  title: "Quick Notes",
  description: "Scratchpad for notes",
  icon: "layout",
  channel: "codeterm-plugins",
  plugin_id: "quick-notes",
  version: "1.0.0",
  when: ["take notes"],
  opens: [],
  has_backend: false,
  compatible: true,
  install: "domios app install quick-notes",
};

const BACKEND_APP: AvailableChannelApp = {
  slug: "media-studio",
  title: "Media Studio",
  description: "Timeline media editor",
  icon: "film",
  channel: "codeterm-plugins",
  plugin_id: "media-studio",
  version: "2.0.0",
  when: ["edit video"],
  opens: ["media-project"],
  has_backend: true,
  backend_command: "node app/server.mjs",
  compatible: true,
  install: "domios app install media-studio --yes",
};

describe("storeChannelAppsModel", () => {
  test("shows uninstalled official apps only in all/general filters and matches query fields", () => {
    const apps = [STATIC_APP, BACKEND_APP];
    expect(filterAvailableChannelApps(apps, "all", "").map((a) => a.slug)).toEqual([
      "media-studio",
      "quick-notes",
    ]);
    expect(filterAvailableChannelApps(apps, "general", "").map((a) => a.slug)).toEqual([
      "media-studio",
      "quick-notes",
    ]);
    expect(filterAvailableChannelApps(apps, "running", "")).toEqual([]);
    expect(filterAvailableChannelApps(apps, "teams", "")).toEqual([]);
    expect(filterAvailableChannelApps(apps, "agents", "")).toEqual([]);
    expect(filterAvailableChannelApps(apps, "all", "edit video").map((a) => a.slug)).toEqual([
      "media-studio",
    ]);
    expect(filterAvailableChannelApps(apps, "all", "not installed").length).toBe(2);
  });

  test("requires consent review for backend or sensitive-permission apps and allows one-click for static apps", () => {
    expect(channelAppRequiresConsentReview(STATIC_APP)).toBe(false);
    expect(channelAppRequiresConsentReview(BACKEND_APP)).toBe(true);
    expect(
      channelAppRequiresConsentReview({
        ...STATIC_APP,
        sensitive_permissions: ["secrets", "subprocess(ffmpeg)"],
      }),
    ).toBe(true);
  });

  test("formats calm notices for offline, stale, and missing cache states", () => {
    expect(resolveChannelCatalogNotice({ channel: "codeterm-plugins", state: "ready" }, null, true)).toBeNull();
    expect(
      resolveChannelCatalogNotice(
        { channel: "codeterm-plugins", state: "offline", message: "Offline — showing cached official apps." },
        null,
        true,
      ),
    ).toEqual({ state: "offline", message: "Offline — showing cached official apps." });
    expect(
      resolveChannelCatalogNotice({ channel: "codeterm-plugins", state: "missing" }, null, false)?.message,
    ).toContain("not cached");
    expect(
      resolveChannelCatalogNotice(
        { channel: "codeterm-plugins", state: "ready" },
        "Offline — showing cached official apps.",
        true,
      ),
    ).toEqual({ state: "offline", message: "Offline — showing cached official apps." });
  });
});
