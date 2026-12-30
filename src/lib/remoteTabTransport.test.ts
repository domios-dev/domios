import { describe, expect, finish, it } from "../test/standaloneTest";
import { classifyTabTarget, hasCompositeTabArgument, parseCompositeTabId, remoteTransportCall } from "./remoteTabTransport";

describe("remote tab transport adapter", () => {
  it("routes heartbeat projections independently from the peer's queue", () => {
    expect(remoteTransportCall("system_heartbeat_list", { tabId: "mesh:peer/owned" })).toMatchObject({ peerId: "peer", remoteTabId: "owned", method: "GET", suffix: "/system-heartbeats" });
    expect(remoteTransportCall("delayed_send_list", { tabId: "mesh:peer/owned" })).toMatchObject({ peerId: "peer", remoteTabId: "owned", method: "GET", suffix: "/delayed-messages" });
  });
  it("asks the owning peer for the tab's PTY and keeps the composite identity here", () => {
    const call = remoteTransportCall("spawn_pty", { tabId: "mesh:peer/shell", cols: 120, rows: 40, predictedId: "local-guess" });
    expect(call).toMatchObject({ peerId: "peer", remoteTabId: "shell", method: "POST", suffix: "/pty/spawn", body: { cols: 120, rows: 40 } });
    expect(call?.select?.({ pty_id: "peer-pty" })).toBe("mesh:peer/shell");
  });
  it("preserves an immediate timestamp in the peer's camelCase request", () => {
    expect(remoteTransportCall("delayed_send_create", { tabId: "mesh:peer/owned", text: "opaque body", scheduledAtMs: 1 })).toMatchObject({ method: "POST", suffix: "/delayed-messages", body: { text: "opaque body", scheduledAtMs: 1 } });
  });
  it("routes recovery to B without rewriting its page target or the original client tokens", () => {
    const tabId = "mesh:peer-b/shared";
    const target = { kind: "before", id: "row-10" };
    expect(remoteTransportCall("chat_page", { tabId, epoch: "B/epoch", target })).toEqual({
      ordinaryTabId: tabId, peerId: "peer-b", remoteTabId: "shared", method: "POST",
      suffix: "/chat-raw/page", body: { host_transcript: true, epoch: "B/epoch", target }, select: undefined,
    });
    expect(remoteTransportCall("chat_send_admissions", { tabId, clientTokens: ["local/one", "local/two"] })).toEqual({
      ordinaryTabId: tabId, peerId: "peer-b", remoteTabId: "shared", method: "POST",
      suffix: "/chat-send/admissions", body: { clientTokens: ["local/one", "local/two"] }, select: undefined,
    });
  });
  it("passes the exact queue version and send identity to the owning peer", () => {
    const tabId = "mesh:peer-b/shared";
    const action = { action: "append", sendId: "send", correlationId: "token", version: 3, text: "addition" };
    expect(remoteTransportCall("chat_send_queue_change", { tabId, action })).toMatchObject({
      ordinaryTabId: tabId, peerId: "peer-b", remoteTabId: "shared", method: "POST", suffix: "/chat-send/queue", body: action,
    });
  });
  it("resolves child authority from the owning peer's current tab",()=>{
    const call=remoteTransportCall("agent_runtime_child_authority",{tabId:"mesh:peer/owned"});
    expect(call).toMatchObject({peerId:"peer",method:"GET",suffix:"/runtime-authority"});
    expect(call?.select?.({tabs:{owned:{agent_session_id:"root",session_binding_nonce:"fresh",agent_runtime_state:{state:"loaded",epoch:8}}}})).toEqual({rootThreadId:"root",bindingNonce:"fresh",epoch:8});
  });
  it("reads a child through the owning peer without changing its tab binding",()=>{
    expect(remoteTransportCall("agent_runtime_child_history",{tabId:"mesh:peer/owned",threadId:"child",request:{rootThreadId:"root",bindingNonce:"nonce",epoch:4}})).toMatchObject({
      peerId:"peer",remoteTabId:"owned",method:"GET",suffix:"/agent/runtime/children/child/history?rootThreadId=root&bindingNonce=nonce&epoch=4",body:null,
    });
  });
  it("lists and stops a background process on the owning peer",()=>{
    const authority={rootThreadId:"root",bindingNonce:"nonce",epoch:4};
    expect(remoteTransportCall("agent_runtime_background_processes",{tabId:"mesh:peer/owned",request:authority})).toMatchObject({
      peerId:"peer",remoteTabId:"owned",method:"GET",suffix:"/agent/runtime/background-processes?rootThreadId=root&bindingNonce=nonce&epoch=4",body:null,
    });
    expect(remoteTransportCall("agent_runtime_stop_background_process",{tabId:"mesh:peer/owned",request:{...authority,threadId:"child",processId:"process"}})).toMatchObject({
      peerId:"peer",remoteTabId:"owned",method:"POST",suffix:"/agent/runtime/background-processes",body:{...authority,threadId:"child",processId:"process"},
    });
  });
  it("preserves the opaque prompt identity in peer approval replies", () => {
    const identity = { kind: "structured", options: [{ label: "display", value: "native" }], request_id: "opaque" };
    const args = { tabId: "mesh:peer/owned", value: "native", identity };
    expect(remoteTransportCall("mux_respond_prompt", args)).toMatchObject({ peerId: "peer", remoteTabId: "owned", suffix: "/prompt/respond", body: args });
  });

  it("routes native question answers to the exact peer and item", () => {
    const answers = [{ questionId: "q", values: ["native-a"] }];
    expect(remoteTransportCall("agent_runtime_answer_question", { tabId: "mesh:peer/owned", itemId: "item/a", answers }))
      .toMatchObject({ peerId: "peer", remoteTabId: "owned", method: "POST", suffix: "/agent/runtime/questions/item%2Fa/answer", body: { answers } });
  });

  it("routes runtime Retry to the exact peer tab without a send payload", () => {
    expect(remoteTransportCall("agent_runtime_retry", { tabId: "mesh:peer/owned" })).toEqual({
      ordinaryTabId: "mesh:peer/owned", peerId: "peer", remoteTabId: "owned",
      method: "POST", suffix: "/agent/runtime/retry", body: null, select: undefined,
    });
  });
  it("routes staged model cancellation to the owning daemon", () => {
    const call = remoteTransportCall("switch_agent_model", { tabId: "mesh:peer/owned", model: "", cancel: true });
    expect(call?.suffix).toBe("/agent/model");
    expect(call?.body).toEqual({ model: "", reasoning_effort: undefined, runtime_mode: undefined, cancel: true });
  });
  it("preserves explicit fresh session intent for the owning tab", () => {
    const call = remoteTransportCall("restart_agent_tab", { tabId: "mesh:peer/restored", fresh: true });
    expect(call?.suffix).toBe("/agent/restart");
    expect(call?.remoteTabId).toBe("restored");
    expect(call?.body).toEqual({ fresh: true });
  });
  it("reruns a restored shell on the owning peer", () => {
    expect(remoteTransportCall("mux_rerun_restored_shell", { tabId: "mesh:peer/restored" })).toEqual({
      ordinaryTabId: "mesh:peer/restored", peerId: "peer", remoteTabId: "restored",
      method: "POST", suffix: "/rerun-restored-shell", body: null, select: undefined,
    });
  });
  it("routes local previews to the composite tab's owning daemon", () => {
    for (const command of ["read_local_preview_file", "read_html_preview_file", "check_local_preview_files"]) {
      const call = remoteTransportCall(command, { tabId: "mesh:peer/shared", path: "/work/preview.html", kind: "page", paths: ["/work/preview.html"] });
      expect(call?.peerId).toBe("peer");
      expect(call?.remoteTabId).toBe("shared");
      expect(call?.suffix).toBe(command === "check_local_preview_files" ? "/preview/check" : "/preview/read");
    }
  });

  it("uses provider stop for managed calls and preserves legacy PTY interrupts", () => {
    expect(remoteTransportCall("interrupt_agent", { tabId: "mesh:peer/tab", ptyId: "mesh:peer/pty" })?.suffix).toBe("/stop");
    expect(remoteTransportCall("interrupt_agent", { ptyId: "mesh:peer/pty" })?.suffix).toBe("/pty/write");
  });

  it("routes every local-component action to the composite owner", () => {
    for (const command of [
      "mux_close_tab", "mux_rename_tab", "mux_set_focused_tab", "get_tab_text",
      "get_tab_output", "write_pty_string", "resize_pty", "read_pty", "chat_start",
      "chat_stop", "chat_backfill", "chat_send_text", "chat_send_status", "claim_resize_owner",
    ]) {
      const call = remoteTransportCall(command, { tabId: "mesh:peer/shared", ptyId: "mesh:peer/shared" });
      expect(call?.peerId).toBe("peer");
      expect(call?.ordinaryTabId).toBe("mesh:peer/shared");
    }
  });

  it("maps chat lifecycle and real resize ownership to exact remote REST bodies", () => {
    const start = remoteTransportCall("chat_start", { tabId: "mesh:peer/shared", subscriptionId: "sub-1" });
    const stop = remoteTransportCall("chat_stop", { tabId: "mesh:peer/shared", subscriptionId: "sub-1" });
    expect(start?.body).toEqual({ host_transcript: true, subscriptionId: "sub-1" });
    expect(stop?.body).toEqual({ subscriptionId: "sub-1" });
    const knownCut = { epoch: "owner/visit", revision: 10 };
    expect(remoteTransportCall("chat_start", { tabId: "mesh:peer/shared", subscriptionId: "sub-1", knownCut })?.body)
      .toEqual({ host_transcript: true, subscriptionId: "sub-1", known_cut: knownCut });
    expect(remoteTransportCall("chat_backfill", { tabId: "mesh:peer/shared", beforeOffset: 3, offsetKind: "items" })?.body)
      .toEqual({ host_transcript: true, before_offset: 3, max_bytes: undefined, offset_kind: "items" });
    expect(remoteTransportCall("chat_page", { tabId: "mesh:peer/shared", epoch: knownCut.epoch, target: { kind: "before", id: "own-row" } })?.body)
      .toEqual({ host_transcript: true, epoch: knownCut.epoch, target: { kind: "before", id: "own-row" } });
    const claim = remoteTransportCall("claim_resize_owner", {
      tabId: "mesh:peer/shared", ptyId: "mesh:peer/pty-1", clientId: "client-1", cols: 91, rows: 33, force: true,
    });
    expect(claim?.suffix).toBe("/pty/claim-resize");
    expect(claim?.body).toMatchObject({ client_id: "client-1", cols: 91, rows: 33, force: true });
    expect(claim?.select?.({
      owner: { tab_id: "shared", pty_id: "pty-1", client_id: "client-1" },
      current_size: { cols: 80, rows: 24 },
    })).toMatchObject({
      owner: { tab_id: "mesh:peer/shared", pty_id: "mesh:peer/pty-1", client_id: "client-1" },
      current_size: { cols: 80, rows: 24 },
    });
    const resize = remoteTransportCall("resize_pty", {
      tabId: "mesh:peer/shared", ptyId: "mesh:peer/pty-1", clientId: "client-1", cols: 160, rows: 48,
    });
    expect(resize?.suffix).toBe("/pty/resize");
    expect(resize?.body).toEqual({ cols: 160, rows: 48, client_id: "client-1" });
    const send = remoteTransportCall("chat_send_text", {
      tabId: "mesh:peer/shared",
      text: "hello",
      clientToken: "optimistic-1",
    });
    expect(send?.body).toEqual({ text: "hello", client_token: "optimistic-1" });
    const recipient = { provider_id: "fixture", binding_nonce: "own-launch", session_id: "own-session" };
    expect(remoteTransportCall("chat_send_text", {
      tabId: "mesh:peer/shared", text: "/help", clientToken: "once", expectedRecipient: recipient,
    })?.body).toEqual({ text: "/help", client_token: "once", expected_recipient: recipient });
  });

  it("treats a vanished remote prompt as a quiet no-op", () => {
    const respond = remoteTransportCall("mux_respond_prompt", {
      tabId: "mesh:peer/shared",
      value: "2",
    });
    expect(respond?.suffix).toBe("/prompt/respond");
    expect(respond?.select?.({ ok: false, reason: "prompt_not_on_screen" })).toBeUndefined();
    expect(respond?.select?.({ ok: true })).toEqual({ ok: true });
  });

  it("composite to raw and raw to composite identity mapping both directions", () => {
    const peerId = "home-laptop";
    const rawTabId = "tab-42";
    const composite = `mesh:${peerId}/${rawTabId}`;
    const commands = [
      "mux_close_tab", "mux_rename_tab", "mux_set_focused_tab", "get_tab_text",
      "get_tab_output", "get_tab_history_raw", "write_pty_string", "interrupt_agent",
      "resize_pty", "read_pty", "claim_resize_owner", "chat_start", "chat_stop",
      "chat_backfill", "chat_send_text", "chat_send_status", "shell_command_snapshot",
      "delayed_send_list", "delayed_send_create", "mux_respond_prompt", "restart_agent_tab", "sleep_tab", "switch_agent_provider", "provider_switch_status", "provider_switch_sessions", "read_provider_history",
      "switch_agent_model",
    ];

    // OUTBOUND: every command kind rewrites the composite owner to the raw peer tab id.
    for (const command of commands) {
      const call = remoteTransportCall(command, { tabId: composite, ptyId: composite });
      expect(call).not.toBeNull();
      expect(call?.peerId).toBe(peerId);
      expect(call?.ordinaryTabId).toBe(composite);
      expect(call?.remoteTabId).toBe(rawTabId);
      // send path derives the raw id as ordinary.slice(`mesh:${peer}/`.length); prove they agree.
      expect(call?.ordinaryTabId.slice(`mesh:${peerId}/`.length)).toBe(call?.remoteTabId);
    }

    const modelSwitch = remoteTransportCall("switch_agent_model", { tabId: composite, model: "opaque-model-5d", reasoningEffort: "high", runtimeMode: "auto", serviceTier: {id:null} });
    expect(modelSwitch?.suffix).toBe("/agent/model");
    expect(modelSwitch?.body).toEqual({ model: "opaque-model-5d", reasoning_effort: "high", runtime_mode: "auto", service_tier: {id:null} });
    const fallbackSwitch = remoteTransportCall("switch_agent_model", { tabId: composite, model: "opaque-model-5d", restartResume: true });
    expect(fallbackSwitch?.body).toEqual({ model: "opaque-model-5d", reasoning_effort: undefined, runtime_mode: undefined, restart_resume: true });
    const sessions = remoteTransportCall("provider_switch_sessions", { tabId: composite, providerId: "target" });
    expect(sessions?.suffix).toBe("/agent/switch-provider/sessions?provider=target");
    const providerSwitch = remoteTransportCall("switch_agent_provider", { tabId: composite, providerId: "target", resumeSessionId: "old-session" });
    expect(providerSwitch?.body).toMatchObject({ provider: "target", resume_session_id: "old-session" });

    // INBOUND: parse is the exact inverse, so a raw peer tab id remaps only to its composite owner.
    const identity = parseCompositeTabId(composite);
    expect(identity).not.toBeNull();
    expect(identity?.peerId).toBe(peerId);
    expect(identity?.remoteTabId).toBe(rawTabId);
    expect(identity?.ordinaryTabId).toBe(composite);
    expect(`mesh:${identity?.peerId}/${identity?.remoteTabId}`).toBe(composite);
    expect(parseCompositeTabId(`mesh:${peerId}/${rawTabId}`)?.ordinaryTabId).toBe(composite);

    // MALFORMED: reject in both directions, never silently fall back to a local target.
    for (const bad of ["mesh:peer/shared/extra", "mesh:/shared", "mesh:peer/", "mesh:peer/a b", "mesh:peer/a?b"]) {
      expect(parseCompositeTabId(bad)).toBeNull();
      expect(classifyTabTarget(bad).kind).toBe("invalid-remote");
      expect(remoteTransportCall("get_tab_output", { tabId: bad })).toBeNull();
    }
  });

  it("never treats a colliding local id or malformed owner as remote", () => {
    expect(remoteTransportCall("get_tab_output", { tabId: "shared" })).toBeNull();
    expect(parseCompositeTabId("mesh:peer/shared/extra")).toBeNull();
    expect(parseCompositeTabId("mesh:/shared")).toBeNull();
    for (const id of ["mesh:peer/a b", "mesh:peer/a?b", "mesh:peer/a&b", "mesh:peer/a#b"]) {
      expect(parseCompositeTabId(id)).toBeNull();
      expect(classifyTabTarget(id).kind).toBe("invalid-remote");
      expect(hasCompositeTabArgument({ tabId: id })).toBe(true);
    }
    expect(hasCompositeTabArgument({ tabId: "mesh:peer/shared" })).toBe(true);
    expect(remoteTransportCall("unmapped_local_command", { tabId: "mesh:peer/shared" })).toBeNull();
  });
});


it("routes reset confirmation and UUID unchanged to the owning machine", () => {
  const request = {action:"redeem",confirmed:true,idempotencyKey:"fixture-key"};
  expect(remoteTransportCall("agent_runtime_reset_credits",{tabId:"mesh:peer/owned",request})).toMatchObject({peerId:"peer",remoteTabId:"owned",method:"POST",suffix:"/agent/runtime/reset-credits",body:request});
});

it("routes goal confirmation with its exact session binding", () => {
  const request = {action:"cancel",confirmed:true,binding:{threadId:"thread",bindingNonce:"nonce",epoch:3},expectedIntent:{goal:"fixture",goalStatus:"active"}};
  expect(remoteTransportCall("agent_runtime_goal",{tabId:"mesh:peer/owned",request})).toMatchObject({peerId:"peer",remoteTabId:"owned",method:"POST",suffix:"/agent/runtime/goal",body:request});
});
finish();
