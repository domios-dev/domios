import { describe, expect, it } from "vitest";
import { createCapabilitiesTransport, invokeCapability, type CapabilitiesClient } from "./capabilities";

function fixture(result: unknown = {}) {
  const calls: unknown[][] = [];
  const request = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    calls.push([method, path, body]);
    return structuredClone(result) as T;
  };
  const client: CapabilitiesClient = {
    json: request,
    localJson: async <T>(method: string, path: string, body?: unknown) => {
      calls.push(["local", method, path, body]);
      return structuredClone(result) as T;
    },
    currentToken: () => "client-token",
    origin: () => "http://capability.fixture",
  };
  return { calls, transport: createCapabilitiesTransport(client), client };
}

describe("capabilities HTTP transport", () => {
  it("passes preview cancellation as request options and omits the argument when absent", async () => {
    const calls: unknown[][] = [];
    const request: CapabilitiesClient["json"] = async <T,>(...args: Parameters<CapabilitiesClient["json"]>) => {
      calls.push(args);
      return {} as T;
    };
    const transport = createCapabilitiesTransport({ ...fixture().client, json: request });
    const args = { tabId: "tab", path: "/report.pdf", kind: "document" };
    await transport.read_local_preview_file(args);
    const signal = new AbortController().signal;
    await transport.read_local_preview_file({ ...args, signal });
    const body = { path: args.path, kind: args.kind };
    expect(calls[0]).toEqual(["POST", "/api/tabs/tab/preview/read", body]);
    expect(calls[1]).toEqual(["POST", "/api/tabs/tab/preview/read", body, { signal }]);
  });

  it("only explicit provider Re-check adds the refresh request flag", async () => {
    const { transport, calls } = fixture();
    await transport.provider_cli_status({ providerId: "fixture" });
    await transport.provider_cli_status({ providerId: "fixture", refresh: false });
    await transport.provider_cli_status({ providerId: "fixture", refresh: true });
    await transport.provider_cli_status({ providerId: "fixture", updates: true });
    expect(calls).toEqual([
      ["GET", "/api/agents/providers/fixture/cli", undefined],
      ["GET", "/api/agents/providers/fixture/cli", undefined],
      ["GET", "/api/agents/providers/fixture/cli?refresh=true", undefined],
      ["GET", "/api/agents/providers/fixture/cli?updates=true", undefined],
    ]);
  });

  it("relays provider CLI status and install to the exact peer when peerId is set", async () => {
    const { transport, calls } = fixture({ ok: true, data: { installed: true }, peer: { instance_id: "blackstar" } });
    await expect(transport.provider_cli_status({ providerId: "claude", peerId: "blackstar" })).resolves.toEqual({ installed: true });
    await transport.provider_cli_status({ providerId: "claude", peerId: "blackstar", refresh: true });
    await transport.install_provider_in_tab({ providerId: "claude", peerId: "blackstar" });
    await transport.provider_cli_status({ providerId: "claude", peerId: null });
    await expect(transport.provider_cli_status({ providerId: "claude", peerId: "different" })).rejects.toThrow("different installation");
    expect(calls).toEqual([
      ["local", "POST", "/api/mesh/relay-to", {
        target_instance_id: "blackstar", method: "GET", path: "/api/agents/providers/claude/cli", body: null,
      }],
      ["local", "POST", "/api/mesh/relay-to", {
        target_instance_id: "blackstar", method: "GET", path: "/api/agents/providers/claude/cli?refresh=true", body: null,
      }],
      ["local", "POST", "/api/mesh/relay-to", {
        target_instance_id: "blackstar", method: "POST", path: "/api/agents/providers/claude/install-in-tab", body: null,
      }],
      ["local", "GET", "/api/agents/providers/claude/cli", undefined],
      ["local", "POST", "/api/mesh/relay-to", {
        target_instance_id: "different", method: "GET", path: "/api/agents/providers/claude/cli", body: null,
      }],
    ]);
  });

  it("rejects retired and unregistered commands before dispatch", async () => {
    const { transport, calls } = fixture();
    for (const removed of [
      "account_mesh_link", "mesh_disconnect", "mesh_exit", "mesh_peer_services_list",
      "mesh_peer_service_delete", "mesh_peer_cron_get", "mesh_peer_cron_history",
      "mesh_peer_cron_update", "mesh_peer_cron_delete", "mesh_peer_cron_action",
    ]) {
      await expect(invokeCapability(transport, removed)).rejects.toThrow("No audited HTTP route");
    }
    await expect(invokeCapability(transport, "arbitrary_rust_command")).rejects.toThrow("No audited HTTP route");
    await expect(invokeCapability(transport, "toString")).rejects.toThrow("No audited HTTP route");
    expect(calls).toEqual([]);
  });

  it("keeps Account Mesh commands on local-only account routes", async () => {
    const { transport, calls } = fixture({ ok: true });
    const target = { installation_id: "laptop", key_id: "k".repeat(64), key_generation: 1, slot_revision: 3 };
    await transport.account_mesh_state();
    await transport.account_mesh_enroll();
    await transport.account_mesh_list();
    await transport.account_mesh_rename_self({ expectedMetadataRevision: 2, displayName: "Desk" });
    await transport.account_mesh_revoke({ target });
    await transport.account_mesh_remove_stale({ installationIds: ["old-1", "old-2"] });
    await transport.account_mesh_session_revoke({ installationId: "laptop" });
    await transport.account_mesh_session_revoke({});
    await transport.account_mesh_acknowledge_limit({ requestId: "r1" });
    expect(calls).toEqual([
      ["local", "GET", "/api/account/mesh", undefined],
      ["local", "POST", "/api/account/mesh/enroll", undefined],
      ["local", "POST", "/api/account/mesh/list", undefined],
      ["local", "POST", "/api/account/mesh/rename", { expected_metadata_revision: 2, display_name: "Desk" }],
      ["local", "POST", "/api/account/mesh/revoke", { target }],
      ["local", "POST", "/api/account/mesh/remove-stale", { installation_ids: ["old-1", "old-2"] }],
      ["local", "POST", "/api/account/mesh/session-revoke", { installation_id: "laptop" }],
      ["local", "POST", "/api/account/mesh/session-revoke", { installation_id: null }],
      ["local", "POST", "/api/account/mesh/limit-notice/ack", { request_id: "r1" }],
    ]);
  });

  it("reads heartbeat projections separately from queued messages", async () => {
    const { transport, calls } = fixture([]);
    await transport.delayed_send_list({ tabId: "tab/a" });
    await transport.system_heartbeat_list({ tabId: "tab/a" });
    expect(calls).toEqual([
      ["GET", "/api/tabs/tab%2Fa/delayed-messages", undefined],
      ["GET", "/api/tabs/tab%2Fa/system-heartbeats", undefined],
    ]);
  });

  it("carries grouped model usage without changing it into quota", async () => {
    const groups = [{ group: "fast", messages: 3, input_tokens: 4, output_tokens: 5, cost_micros: 6 }];
    const { transport, calls } = fixture(groups);
    expect(await transport.provider_model_usage({ providerId: "drop/in" })).toEqual(groups);
    expect(await transport.provider_model_usage({ providerId: "drop/in", accountId: "work account" })).toEqual(groups);
    expect(calls).toEqual([
      ["GET", "/api/agents/providers/drop%2Fin/model-usage", undefined],
      ["GET", "/api/agents/providers/drop%2Fin/model-usage?account_id=work%20account", undefined],
    ]);
  });

  it("uses the exact machine and account for snapshot and model reads", async () => {
    const { transport, calls } = fixture({ ok: true, data: { session_pct: 31 }, peer: { instance_id: "peer" } });
    const scope = { peerId: "peer", accountId: "work account" };
    await expect(transport.usage_latest({ provider: "claude", ...scope })).resolves.toEqual({ session_pct: 31 });
    await transport.provider_model_usage({ providerId: "claude", ...scope });
    await transport.usage_latest({ provider: "claude", ...scope, peerId: null });
    await expect(transport.usage_latest({ provider: "claude", ...scope, peerId: "different" })).rejects.toThrow("different installation");
    await expect(transport.usage_refresh({ provider: "claude", ...scope })).rejects.toThrow("owning machine");
    expect(calls).toEqual([
      ["local", "POST", "/api/mesh/relay-to", {
        target_instance_id: "peer", method: "GET", path: "/api/usage/latest?provider=claude&account_id=work%20account", body: null,
      }],
      ["local", "POST", "/api/mesh/relay-to", {
        target_instance_id: "peer", method: "GET", path: "/api/agents/providers/claude/model-usage?account_id=work%20account", body: null,
      }],
      ["local", "GET", "/api/usage/latest?provider=claude&account_id=work%20account", undefined],
      ["local", "POST", "/api/mesh/relay-to", {
        target_instance_id: "different", method: "GET", path: "/api/usage/latest?provider=claude&account_id=work%20account", body: null,
      }],
    ]);
  });

  it("requires explicit integration consent and preserves provider identity", async () => {
    const { transport, calls } = fixture();
    await expect(transport.install_provider_integration({ provider_id: "drop-in" })).rejects.toThrow("requires consent");
    await transport.install_provider_integration({ provider_id: "drop-in", consent: true });
    await transport.uninstall_provider_integration({ provider_id: "drop-in" });
    expect(calls).toEqual([
      ["POST", "/api/setup/hooks/install?provider=drop-in", { consent: true, provider: "drop-in" }],
      ["POST", "/api/setup/hooks/uninstall?provider=drop-in", { provider: "drop-in" }],
    ]);
  });

  it("forwards schema provider arguments through every integration and rule capability", async () => {
    const { transport, calls } = fixture();
    const args = { provider_id: "fixture/a & b", consent: true };
    for (const command of [
      "check_provider_integration", "install_provider_integration", "uninstall_provider_integration",
      "restore_provider_integration", "check_provider_rule", "install_provider_rule",
    ]) await invokeCapability(transport, command, args);
    expect(calls).toEqual([
      ["GET", "/api/setup/hooks?provider=fixture%2Fa%20%26%20b", undefined],
      ["POST", "/api/setup/hooks/install?provider=fixture%2Fa%20%26%20b", { consent: true, provider: "fixture/a & b" }],
      ["POST", "/api/setup/hooks/uninstall?provider=fixture%2Fa%20%26%20b", { provider: "fixture/a & b" }],
      ["POST", "/api/setup/hooks/restore?provider=fixture%2Fa%20%26%20b", undefined],
      ["GET", "/api/setup/rules?provider=fixture%2Fa%20%26%20b", undefined],
      ["POST", "/api/setup/rules/install?provider=fixture%2Fa%20%26%20b", undefined],
    ]);
  });

  it("uses PATCH for configuration and restores only the authenticated client's token", async () => {
    const { transport, calls } = fixture({ api: { token: "redacted", port: 7685 } });
    expect(await transport.get_config()).toEqual({ api: { token: "client-token", port: 7685 } });
    await transport.update_config({
      config: { theme: { name: "custom" }, chat_wallpaper: { background: { pattern: "dots" } } },
    });
    expect(calls[1]).toEqual(["PATCH", "/api/config", { theme: { name: "custom" } }]);
  });

  it("relays peer-scoped config and settings reads/writes to the exact peer without stamping local token", async () => {
    const { transport, calls } = fixture({
      ok: true,
      data: { api: { token: null, port: 7707 }, general_agent: { agent_provider: "codex" } },
      peer: { instance_id: "r161" },
    });
    const remoteConfig = await transport.get_config({ peerId: "r161" });
    expect(remoteConfig).toEqual({ api: { token: null, port: 7707 }, general_agent: { agent_provider: "codex" } });
    await transport.update_config({
      peerId: "r161",
      config: { general_agent: { agent_provider: "claude" }, chat_wallpaper: { background: { pattern: "dots" } } },
    });
    await transport.list_agent_providers({ peerId: "r161", metadataOnly: true });
    await transport.push_channel_roster({ peerId: "r161" });
    await transport.check_provider_integration({ peerId: "r161", provider_id: "claude" });
    expect(calls).toEqual([
      ["local", "POST", "/api/mesh/relay-to", { target_instance_id: "r161", method: "GET", path: "/api/config", body: null }],
      ["local", "POST", "/api/mesh/relay-to", { target_instance_id: "r161", method: "PATCH", path: "/api/config", body: { general_agent: { agent_provider: "claude" } } }],
      ["local", "POST", "/api/mesh/relay-to", { target_instance_id: "r161", method: "GET", path: "/api/agents/providers?metadata_only=true", body: null }],
      ["local", "POST", "/api/mesh/relay-to", { target_instance_id: "r161", method: "GET", path: "/api/notifications/channels", body: null }],
      ["local", "POST", "/api/mesh/relay-to", { target_instance_id: "r161", method: "GET", path: "/api/setup/hooks?provider=claude", body: null }],
    ]);
  });

  it("relays fs_list_dir and fs_mkdir to the exact peer when peerId is set", async () => {
    const { transport, calls } = fixture({ ok: true, data: { path: "/srv/demo" }, peer: { instance_id: "r161" } });
    await expect(transport.fs_list_dir({ path: "/srv", showHidden: true, peerId: "r161" })).resolves.toEqual({ path: "/srv/demo" });
    await expect(transport.fs_mkdir({ parent: "/srv", name: "demo", peerId: "r161" })).resolves.toEqual({ path: "/srv/demo" });
    await transport.fs_list_dir({ path: "/local", showHidden: false });
    await transport.fs_mkdir({ parent: "/local", name: "dir", peerId: null });
    expect(calls).toEqual([
      ["local", "POST", "/api/mesh/relay-to", {
        target_instance_id: "r161", method: "GET", path: "/api/fs/list-dir?path=%2Fsrv&show_hidden=true", body: null,
      }],
      ["local", "POST", "/api/mesh/relay-to", {
        target_instance_id: "r161", method: "POST", path: "/api/fs/mkdir", body: { parent: "/srv", name: "demo" },
      }],
      ["GET", "/api/fs/list-dir?path=%2Flocal&show_hidden=false", undefined],
      ["local", "POST", "/api/fs/mkdir", { parent: "/local", name: "dir" }],
    ]);
  });

  it("uses host operations in either shell, with bare results preserved", async () => {
    const { transport, calls } = fixture("host-result");
    expect(await transport.get_default_cwd()).toBe("host-result");
    expect(await transport.get_themes_dir()).toBe("host-result");
    await transport.get_shell_diagnostics();
    await transport.suggest_install_pwsh();
    await transport.attachment_path_kinds({ paths: ["host/file"] });
    await transport.report_webgl_status({ state: "loaded" });
    expect(calls).toEqual([
      ["GET", "/api/system/default-cwd", undefined],
      ["GET", "/api/themes/location", undefined],
      ["GET", "/api/system/shell-diagnostics", undefined],
      ["POST", "/api/system/install-pwsh", undefined],
      ["POST", "/api/attachments/path-kinds", { paths: ["host/file"] }],
      ["POST", "/api/diagnostics/webgl", { state: "loaded", detail: undefined }],
    ]);
  });

  it("uploads bytes through attachment APIs and unwraps persisted paths", async () => {
    const { transport, calls } = fixture({ path: "/persisted/attachment" });
    expect(await transport.save_clipboard_image({ bytes: [1, 2], ext: "png" })).toBe("/persisted/attachment");
    expect(await transport.save_clipboard_file({ bytes: [3], filename: "file.txt" })).toBe("/persisted/attachment");
    expect(calls).toEqual([
      ["POST", "/api/attachments/clipboard-image", { bytes: [1, 2], ext: "png" }],
      ["POST", "/api/attachments/clipboard-file", { bytes: [3], filename: "file.txt" }],
    ]);
    expect(transport).not.toHaveProperty("copy_image_to_clipboard");
  });

  it("keeps local daemon attachment handoff and model provider operations local", async () => {
    const { transport, calls } = fixture();
    await transport.mesh_transfer_attachment({ ordinaryTabId: "mesh:peer/tab", peerId: "peer", path: "/file", kind: "image" });
    await transport.attachment_path_kinds({ paths: ["/file"], local: true });
    await transport.model_provider_manage({ providerId: "provider/a", request: { action: "list" } });
    expect(calls).toEqual([
      ["local", "POST", "/api/mesh/attachments/transfer", { ordinary_tab_id: "mesh:peer/tab", peer_id: "peer", path: "/file", kind: "image" }],
      ["local", "POST", "/api/attachments/path-kinds", { paths: ["/file"] }],
      ["local", "POST", "/api/model-providers?provider=provider%2Fa", { action: "list" }],
    ]);
  });

  it("preserves notification answer identity and rejects preview requests without a tab", async () => {
    const { transport, calls } = fixture();
    await transport.answer_notification({ id: "notice/a", label: "Approve" });
    expect(calls).toEqual([["POST", "/api/notifications/notice%2Fa/answer", { label: "Approve" }]]);
    await expect(transport.read_html_preview_file({ path: "/file" })).rejects.toThrow("tab identity");
  });

  it("propagates HTTP errors without dropping status or reason", async () => {
    const { client } = fixture();
    const failure = Object.assign(new Error("provider unavailable"), { status: 503 });
    client.json = async () => { throw failure; };
    await expect(createCapabilitiesTransport(client).provider_model_usage({ providerId: "p" })).rejects.toBe(failure);
  });
});
