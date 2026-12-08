import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  __readWorkspaceAppsForTest,
  __resetWorkspaceAppsStoreForTest,
  __seedWorkspaceAppsForTest,
  __setWorkspaceAppsClientForTest,
  refreshWorkspaceApps,
  upsertActiveWorkspaceApp,
  type ActiveAppInstance,
  type WorkspaceAppsListResponse,
} from "./workspaceApps";

function app(app_id: string): ActiveAppInstance {
  return {
    app_id,
    slug: null,
    workspace_id: "ws-1",
    title: app_id,
    description: "",
    icon: "sparkles",
    saved: false,
    source: { kind: "dir", path: "/tmp/demo" },
    serve_url: "http://127.0.0.1:49000/index.html",
    frame_url: "http://127.0.0.1:49000/index.html",
    controller_tab_id: null,
    controller_tab_title: null,
    scope: { kind: "general" },
    revision: 1,
    state: null,
    created_at: 1000,
  } as ActiveAppInstance;
}

/** list() calls answered in order by the test. */
function deferredLists() {
  const pending: Array<(response: WorkspaceAppsListResponse) => void> = [];
  __setWorkspaceAppsClientForTest({
    list: () => new Promise<WorkspaceAppsListResponse>((resolve) => pending.push(resolve)),
  });
  return pending;
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("workspace apps cache edits during a list in flight", () => {
  beforeEach(() => __resetWorkspaceAppsStoreForTest());
  afterEach(() => {
    __setWorkspaceAppsClientForTest(null);
    __resetWorkspaceAppsStoreForTest();
  });

  it("drops a list response that predates an opened app and fetches again", async () => {
    __seedWorkspaceAppsForTest("ws-1", { active: [app("old")], saved: [] });
    const lists = deferredLists();
    const refreshing = refreshWorkspaceApps("ws-1");
    await settle();
    expect(lists).toHaveLength(1);

    upsertActiveWorkspaceApp(app("fresh"));
    lists[0]({ active: [app("old")], saved: [] });
    await refreshing;
    await settle();

    // The stale answer never lands as a loaded feed without the app.
    const meanwhile = __readWorkspaceAppsForTest("ws-1");
    expect(meanwhile.loading).toBe(true);
    expect(meanwhile.active.map((item) => item.app_id)).toEqual(["old", "fresh"]);
    expect(lists).toHaveLength(2);

    lists[1]({ active: [app("old"), app("fresh")], saved: [] });
    await settle();
    const settled = __readWorkspaceAppsForTest("ws-1");
    expect(settled.loading).toBe(false);
    expect(settled.active.map((item) => item.app_id)).toEqual(["old", "fresh"]);
  });
});
