import { describe, expect, it } from "vitest";
import type { MultiplexerState } from "../../lib/types";
import type { ActiveAppInstance } from "../../lib/workspaceApps";
import { resolveWorkspaceAppAskTarget } from "./workspaceAppAskModel";
import { appAskNoTargetNotice, peerAskInventoryFromSnapshot } from "./workspaceAppAskPeer";

const app = {
  controller_tab_id: "owner",
  controller_tab_title: "Owner",
  scope: { kind: "general" },
  bundled_by_team: null,
} as unknown as ActiveAppInstance;

function snapshot(...ids: string[]): MultiplexerState {
  const all: Record<string, unknown> = {
    owner: { id: "owner", title: "Owner", agent_type: "codex", workspace_id: "work" },
    main: { id: "main", title: "Main", agent_type: "codex", workspace_id: "general", role: "Manager", role_profile: "general_agent", protected: true },
  };
  return {
    workspaces: [
      { id: "general", name: "General", protected: true, tabs: ids.filter((id) => id === "main") },
      { id: "work", name: "Work", tabs: ids.filter((id) => id !== "main") },
    ],
    tabs: Object.fromEntries(ids.map((id) => [id, all[id]])),
  } as unknown as MultiplexerState;
}

function resolveRemote(...ids: string[]) {
  const peer = peerAskInventoryFromSnapshot("rog", "ROG", snapshot(...ids));
  return resolveWorkspaceAppAskTarget(app, peer.tabs, {
    peerId: "rog",
    generalTab: peer.general,
    completeInventory: true,
  });
}

describe("remote app Ask target", () => {
  it("reaches the owner on the app's machine", () => {
    expect(resolveRemote("owner", "main")).toMatchObject({
      status: "owner",
      target: { tabId: "owner", sendTabId: "mesh:rog/owner" },
    });
  });

  it("falls back to the peer's General when the owner is gone", () => {
    expect(resolveRemote("main")).toMatchObject({
      status: "unowned",
      generalFallback: { tabId: "main", sendTabId: "mesh:rog/main" },
    });
  });

  it("names the machine when neither is available or reachable", () => {
    expect(resolveRemote()).toEqual({ status: "unowned", generalFallback: null });
    const peer = peerAskInventoryFromSnapshot("rog", "ROG", snapshot());
    expect(appAskNoTargetNotice(peer)).toContain("ROG");
    expect(appAskNoTargetNotice({ ...peer, reachable: false })).toContain("ROG");
  });
});
