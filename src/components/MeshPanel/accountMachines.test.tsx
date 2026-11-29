import { connectionPresentation } from "./connectionPhase";
import { describe, expect, it } from "vitest";
import { myMachinesView, type MyMachinesView } from "./accountMachines";
import { accountCanvas } from "./accountCanvas";
import { machine, macRow, NOW, pair, selfRow, snapshot, targetOf } from "./accountMachines.testdata";
import type { AccountMeshSnapshot } from "./accountMeshClient";
import type { PeerStatus } from "./useMeshData";

function account(state: AccountMeshSnapshot) {
  const view = myMachinesView({ account: "signed_in", snapshot: state, now: NOW });
  if (view.kind !== "account") throw new Error("expected account view");
  return view;
}
const canvas = (view: MyMachinesView, peers: PeerStatus[] = []) => accountCanvas({ view, peers, loadFailed: false, listFailed: false, failures: new Map() });

describe("account installation projection", () => {
  it("renders exactly one row per installation, retaining equal display names", () => {
    const first = machine("one", "BLACKSTAR");
    const second = machine("two", "BLACKSTAR");
    const view = account(snapshot({ registry: { observed_at: NOW, rows: [selfRow, first, first, second] } }));
    expect(view.machines.map(row => row.key)).toEqual(["one", "two"]);
    expect(view.saved).toEqual([]);
  });
  it("never joins a connection by display name or invents a row for an unknown connection", () => {
    const state = snapshot({ pairs: [pair("old-machine", "MacBook", { installation_id: "other-installation" })] });
    const view = account(state);
    expect(view.machines.find(row => row.key === macRow.installation_id)?.pairInstanceId).toBeNull();
    expect(view.saved).toEqual([]);
    expect(view.machines).toHaveLength(2);
  });
  it("joins the registry and live transport by installation identity despite differing names", () => {
    const view = account(snapshot({ pairs: [pair("transport", "old name", { installation_id: macRow.installation_id })] }));
    const row = view.machines.find(row => row.key === macRow.installation_id)!;
    expect(row).toMatchObject({ name: "MacBook", pairInstanceId: "transport", status: "linked" });
    const peer: PeerStatus = { instance_id: "transport", name: "old name", ip: "192.0.2.9", api_port: 7685, online: true, access_level: "full", last_seen: null, relay_protocol_version: 2 };
    const projected = canvas(view, [peer]);
    expect(projected.peerFooters.get("transport")?.row.key).toBe(macRow.installation_id);
    expect(projected.nodes.map(node => node.key)).not.toContain(macRow.installation_id);
    expect(projected.nodes.length + projected.peerFooters.size).toBe(2);
  });
  it("shows the six owner installations once, without inferring a shared identity from names", () => {
    const rows = ["ubunta", "BLACKSTAR", "rollacodebot", "green", "ROG", "air"].map((name, index) => machine(`installation-${index}`, name));
    const state = snapshot({ local_installation_id: rows[0].installation_id, self: { ...snapshot().self!, installation_id: rows[0].installation_id }, registry: { observed_at: NOW, rows },
      pairs: rows.slice(1).map((row, index) => pair(`transport-${index}`, row.display_name!, { installation_id: row.installation_id })) });
    const view = account(state);
    expect(view.machines).toHaveLength(5);
    expect(view.machines.every(row => row.status === "linked")).toBe(true);
    expect(view.self?.installationId).toBe(rows[0].installation_id);
  });
  it("names the sign-in needed on green even when its last heartbeat was online", () => {
    const green = machine("green-installation", "green", { presence: "signed_out" });
    const row = account(snapshot({ registry: { observed_at: NOW, rows: [selfRow, green] }, pairs: [pair("green-peer", "green", { installation_id: green.installation_id })] })).machines[0];
    expect(row).toMatchObject({ status: "signed_out", detail: "Sign in on green", online: false, canSignOut: false });
    expect(row.controls.revoke).toEqual(targetOf(green));
  });
  it("keeps stale active installations visible and removable", () => {
    const stale = machine("stale", "Offline machine", { endpoint: { tailnet_ip: "192.0.2.8", api_port: 7685, expires_at: NOW - 1 } });
    const row = account(snapshot({ registry: { observed_at: NOW, rows: [selfRow, stale] } })).machines[0];
    expect(row.status).toBe("endpoint_stale");
    expect(row.controls.revoke).toEqual(targetOf(stale));
    expect(canvas(account(snapshot({ registry: { observed_at: NOW, rows: [selfRow, stale] } }))).nodes).toHaveLength(1);
  });
  it("shows automatic connection progress without a per-edge action", () => {
    const view = account(snapshot({ connections: [{ installation_id: macRow.installation_id, phase: "connecting" }] }));
    expect(view.machines[0].status).toBe("linking");
    expect(canvas(view).nodes.every(node => node.action === null)).toBe(true);
  });
  it("blocks signed-out local access without showing saved connections", () => {
    const view = myMachinesView({ account: "signed_out", snapshot: snapshot({ traffic: "blocked_signed_out", pairs: [pair("peer", "Old machine")] }), now: NOW });
    expect(view).toMatchObject({ kind: "sign_in", blocked: true, saved: [] });
    expect(canvas(view).nodes).toEqual([]);
  });
  it("preserves rejoin and enrollment refusal causes", () => {
    expect(account(snapshot({ enrollment: "refused", last_refusal: { reason: "generation_mismatch" } })).reauthRequired).toBe(true);
    const view = account(snapshot({ traffic: "plan_limit_locked", enrollment: "refused", last_refusal: { reason: "mesh.machines", limit: 2, active_count: 2 } }));
    expect(view.machineLimit).toEqual({ limit: 2, activeCount: 2 });
    expect(canvas(view).nodes.every(node => node.action?.kind === "plans")).toBe(true);
  });
});

 it("requires registry evidence for removed copy while retaining sign-in recovery", () => {
   const refused = snapshot({ self: null, registry: null, enrollment: "refused", last_refusal: { reason: "revoked" } });
   expect(account(refused).removed).toBe(false);
   expect(account(refused).reauthRequired).toBe(true);
   expect(account(snapshot({ ...refused, registry: { observed_at: NOW, rows: [{ ...selfRow, active: false }] } })).removed).toBe(true);
 });

describe("mesh connection phase presentation", () => {
  it.each(["discovering", "connecting", "verifying", "committing"] as const)("shows %s as active work", phase => {
    expect(connectionPresentation(phase).connecting).toBe(true);
  });
  it.each(["ready", "failed", "retrying", "auth_refused", "membership_expired", "peer_needs_update", undefined] as const)("does not animate %s", phase => {
    expect(connectionPresentation(phase).connecting).toBe(false);
  });
  it.each([
    [undefined, "waiting"], ["ready", "waiting"], ["failed", "unreachable"], ["retrying", "unreachable"], ["verifying", "linking"], ["auth_refused", "auth_refused"], ["membership_expired", "membership_expired"], ["peer_needs_update", "peer_needs_update"],
  ] as const)("requires a published phase and authenticated transport for %s", (phase, status) => {
    const view = myMachinesView({ account: "signed_in", now: NOW, snapshot: snapshot({
      connections: phase ? [{ installation_id: macRow.installation_id, phase }] : [],
    }) });
    expect(view.kind === "account" && view.machines[0].status).toBe(status);
  });
  it("uses a current authenticated pair as ready, and never uses a stale ready phase", () => {
    const state = snapshot({ connections: [{ installation_id: macRow.installation_id, phase: "ready" }],
      pairs: [pair("peer", "Mac", { installation_id: macRow.installation_id })] });
    const input = { account: "signed_in" as const, now: NOW, snapshot: state };
    const online = myMachinesView(input);
    expect(online.kind === "account" && online.machines[0].status).toBe("linked");
    state.pairs[0].online = false;
    const offline = myMachinesView(input);
    expect(offline.kind === "account" && offline.machines[0].status).toBe("unreachable");
  });
  it("blocks active progress when the peer or local account is signed out", () => {
    const state = snapshot({ connections: [{ installation_id: macRow.installation_id, phase: "verifying" }],
      traffic: "blocked_signed_out" });
    const view = myMachinesView({ account: "signed_in", now: NOW, snapshot: state });
    expect(view.kind === "account" && view.machines.some(peer => peer.connecting)).toBe(false);
  });
});


describe("mesh refusal overrides", () => {
  it.each(["auth_refused", "membership_expired", "peer_needs_update"] as const)("keeps %s visible despite a successful public ping", phase => {
    const view = myMachinesView({ account: "signed_in", now: NOW, snapshot: snapshot({
      connections: [{ installation_id: macRow.installation_id, phase }],
      pairs: [pair("peer", "Mac", { installation_id: macRow.installation_id })],
    }) });
    expect(view.kind === "account" && view.machines[0]).toMatchObject({ status: phase, online: false });
  });
});

describe("switched-account binding projection", () => {
  it("projects a connected, browsable peer as linked when signed into another account than the first owner", () => {
    const remote = machine("inst-blackstar-1", "BLACKSTAR #1");
    const state = snapshot({
      binding: "other",
      traffic: "open",
      enrollment: "enrolled",
      registry: { observed_at: NOW, rows: [selfRow, remote] },
      pairs: [pair("peer-blackstar-1", "BLACKSTAR", { installation_id: remote.installation_id, online: true })],
    });
    const view = account(state);
    expect(view.self?.readOnly).toBe(false);
    expect(view.machines[0]).toMatchObject({
      key: remote.installation_id,
      status: "linked",
      detail: "Connected",
      online: true,
      canSignOut: true,
    });
    expect(view.machines[0].target).toEqual(targetOf(remote));
    const peer: PeerStatus = {
      instance_id: "peer-blackstar-1", name: "BLACKSTAR", ip: "192.0.2.9", api_port: 7685,
      online: true, access_level: "full", last_seen: null, relay_protocol_version: 2,
    };
    const projected = canvas(view, [peer]);
    expect(projected.peerFooters.get("peer-blackstar-1")).toMatchObject({
      status: "Connected",
      tone: "ok",
    });
  });

  it("still projects blocked when mesh traffic is genuinely blocked on this machine", () => {
    const state = snapshot({
      binding: "other",
      traffic: "open",
      enrollment: "refused",
      last_refusal: { reason: "enrollment_budget" },
      registry: { observed_at: NOW, rows: [selfRow, macRow] },
    });
    const view = account(state);
    expect(view.self?.readOnly).toBe(true);
    expect(view.machines[0]).toMatchObject({
      status: "blocked",
      detail: "Mesh is blocked on this machine",
      target: null,
    });
  });

  it("uses recent past membership expiry instead of month-old sign-in time for expired lastSeenAt", () => {
    const expiredRow = {
      ...macRow,
      installation_id: "inst-green",
      display_name: "green",
      authenticated_at: NOW - 30 * 86_400,
      admitted_at: NOW - 30 * 86_400,
      membership_expires_at: NOW - 31 * 3600,
      endpoint: { ...macRow.endpoint!, expires_at: NOW - 31 * 3600 },
    };
    const state = snapshot({ registry: { observed_at: NOW, rows: [selfRow, expiredRow] } });
    const view = account(state);
    expect(view.machines[0]).toMatchObject({
      status: "expired",
      lastSeenAt: NOW - 31 * 3600,
    });
  });
});
