import { afterEach, describe, expect, it, vi } from "vitest";
import { TransportError } from "../../lib/transportClient";
import {
  __setLiveTranscriptDetachedBusForTest,
  classifyLiveTranscriptError,
  dispatchLiveTranscriptAction,
  extractRawLiveTranscriptError,
  formatTriggerFailure,
  mapAttachBridgePayload,
  mapFeedbackBridgePayload,
  mapFocusTabBridgePayload,
  mapLoadThoughtsBridgePayload,
  mapMoveHistoryBridgePayload,
  mapRouteBridgePayload,
  mapSaveBridgePayload,
  mapSetAutoResumeBridgePayload,
  mapStartBridgePayload,
  notifyLiveTranscriptReady,
  registerLiveTranscriptController,
  subscribeDetachedLiveTranscriptEvents,
  trainingLogToThoughtItems,
  triggerBlockedReason,
} from "./liveTranscriptBridge";

describe("liveTranscriptBridge payload mappers", () => {
  it("strips autostart and unknown fields from Start Live Mode attach payloads", () => {
    const mapped = mapAttachBridgePayload({
      trigger: "manual",
      autostart: true,
      unknownField: "must-not-forward",
      nested: { rogue: 1 },
    });
    expect(mapped).toEqual({
      body: { trigger: "manual" },
      autostart: true,
    });
    expect(Object.keys(mapped!.body)).toEqual(["trigger"]);
  });

  it("maps Connect Concierge & Start payloads with exact allowed fields only", () => {
    const mapped = mapAttachBridgePayload({
      trigger: "direct_batch",
      provider: "local",
      model: "qwen2.5-3b-instruct-q4_k_m",
      configure: true,
      autostart: true,
      extraFlag: "drop-me",
    });
    expect(mapped).toEqual({
      body: {
        trigger: "direct_batch",
        provider: "local",
        model: "qwen2.5-3b-instruct-q4_k_m",
        configure: true,
      },
      autostart: true,
    });
    expect(Object.keys(mapped!.body).sort()).toEqual([
      "configure",
      "model",
      "provider",
      "trigger",
    ]);
  });

  it("maps modeOnly attach payloads strictly and rejects forbidden or empty modeOnly payloads", () => {
    const mapped = mapAttachBridgePayload({
      modeOnly: true,
      trigger: "manual",
      defaultMicTap: true,
      externalTab: "should-be-dropped",
      provider: "should-be-dropped",
      autostart: true,
    });
    expect(mapped).toEqual({
      body: {
        modeOnly: true,
        trigger: "manual",
        defaultMicTap: true,
      },
      autostart: true,
    });
    expect(mapAttachBridgePayload({ modeOnly: true })).toBeNull();
    expect(mapAttachBridgePayload({ trigger: "invalid_mode" })).toBeNull();
    expect(mapAttachBridgePayload(null)).toBeNull();
  });

  it("maps route range to exact { fromSeq, toSeq } without extra fields", () => {
    const mapped = mapRouteBridgePayload({
      range: { fromSeq: 2, toSeq: 5, extra: "drop" },
      rogue: true,
    });
    expect(mapped).toEqual({ fromSeq: 2, toSeq: 5 });
    expect(Object.keys(mapped!)).toEqual(["fromSeq", "toSeq"]);
    expect(mapRouteBridgePayload({ range: { fromSeq: 5, toSeq: 2 } })).toBeNull();
    expect(mapRouteBridgePayload({ range: { fromSeq: 0, toSeq: 2 } })).toBeNull();
  });

  it("validates feedback, save, load_thoughts, start, move_history, focus_tab, and set_auto_resume", () => {
    expect(
      mapFeedbackBridgePayload({ forwardId: "fwd-1", verdict: "wrong_send", extra: 1 }),
    ).toEqual({ forwardId: "fwd-1", verdict: "wrong_send" });
    expect(mapFeedbackBridgePayload({ forwardId: "fwd-1", verdict: "bogus" })).toBeNull();
    expect(mapFeedbackBridgePayload({ forwardId: "", verdict: "good_send" })).toBeNull();

    expect(mapSaveBridgePayload({ title: "Note", text: "Hello world", extra: 1 })).toEqual({
      title: "Note",
      text: "Hello world",
    });
    expect(mapSaveBridgePayload({ text: "Hello" })).toEqual({
      title: "Live Transcript selection",
      text: "Hello",
    });
    expect(mapSaveBridgePayload({ text: "" })).toBeNull();

    expect(mapLoadThoughtsBridgePayload({ epoch: "ep-1", offset: 16, extra: 1 })).toEqual({
      epoch: "ep-1",
      offset: 16,
    });
    expect(mapLoadThoughtsBridgePayload({ epoch: "ep-1", offset: -4 })).toEqual({
      epoch: "ep-1",
      offset: 0,
    });
    expect(mapLoadThoughtsBridgePayload({ epoch: "" })).toBeNull();

    expect(mapStartBridgePayload({ resume: true, junk: 1 })).toEqual({ resume: true });
    expect(mapStartBridgePayload({ resume: "yes" })).toEqual({});

    expect(mapMoveHistoryBridgePayload({ from: 12 })).toEqual({ from: 12 });
    expect(mapMoveHistoryBridgePayload({ from: null })).toEqual({ from: null });
    expect(mapMoveHistoryBridgePayload({ from: 0 })).toEqual({ from: null });

    expect(mapFocusTabBridgePayload({ tabId: "tab-1", junk: 1 })).toEqual({ tabId: "tab-1" });
    expect(mapFocusTabBridgePayload({ tabId: "  " })).toBeNull();

    expect(mapSetAutoResumeBridgePayload({ enabled: true })).toEqual({ enabled: true });
    expect(mapSetAutoResumeBridgePayload({})).toEqual({ enabled: false });
    expect(mapLoadThoughtsBridgePayload({ epoch: "local", offset: 0, forwardId: "fwd-9" })).toEqual({
      epoch: "local",
      offset: 0,
      forwardId: "fwd-9",
    });
  });

  afterEach(() => {
    __setLiveTranscriptDetachedBusForTest(null);
  });

  it("explains every blocked Send state with one human sentence and formats trigger failures", () => {
    const ready = {
      loaded: true,
      needsSetup: false,
      isConfigured: true,
      conciergeAttached: true,
      conciergeStatus: "ready",
      reviewing: false,
      busy: false,
      hasUnread: true,
      active: false,
    };
    expect(triggerBlockedReason(ready)).toBeNull();
    expect(triggerBlockedReason({ ...ready, loaded: false })).toBe("Still loading transcript.");
    expect(triggerBlockedReason({ ...ready, needsSetup: true })).toBe(
      "Finish Live Transcript setup before sending.",
    );
    expect(triggerBlockedReason({ ...ready, isConfigured: false })).toBe(
      "Connect a Concierge before sending.",
    );
    expect(triggerBlockedReason({ ...ready, conciergeStatus: "needs_attachment" })).toBe(
      "Concierge is not ready yet.",
    );
    expect(triggerBlockedReason({ ...ready, reviewing: true })).toBe(
      "Concierge is already reviewing.",
    );
    expect(triggerBlockedReason({ ...ready, busy: true })).toBe(
      "Wait for the current request to finish.",
    );
    expect(triggerBlockedReason({ ...ready, hasUnread: false, active: false })).toBe(
      "Nothing new to send.",
    );
    expect(triggerBlockedReason({ ...ready, hasUnread: false, active: true })).toBeNull();

    expect(formatTriggerFailure(new TypeError("Failed to fetch"))).toBe(
      "Could not reach Domios to send speech.",
    );
    expect(formatTriggerFailure(new Error("Local Concierge request failed"))).toBe(
      "Couldn't reach the local Concierge model.",
    );

    const wakeErr = new TransportError(
      409,
      "/api/live-transcript/e48ece64/trigger",
      "Local Concierge request failed (error sending request); managed runtime wake failed: plugin I/O may have started; the operation must not be replayed",
    );
    expect(formatTriggerFailure(wakeErr)).toBe("Couldn't reach the local Concierge model.");
    expect(formatTriggerFailure(wakeErr)).not.toContain("/api/live-transcript/");
    expect(extractRawLiveTranscriptError(wakeErr)).toBe(
      "Local Concierge request failed (error sending request); managed runtime wake failed: plugin I/O may have started; the operation must not be replayed",
    );
    expect(
      classifyLiveTranscriptError(
        "/api/live-transcript/e48ece64/trigger → HTTP 409: Local Concierge request failed (error sending request); managed runtime wake failed: managed runtime startup timed out while the local model was still loading",
      ),
    ).toEqual({
      summary: "Couldn't reach the local Concierge model.",
      detail:
        "Local Concierge request failed (error sending request); managed runtime wake failed: managed runtime startup timed out while the local model was still loading",
    });
    expect(classifyLiveTranscriptError("Local Concierge has no chat model")).toEqual({
      summary: "No local Concierge model is selected.",
      detail: "Local Concierge has no chat model",
    });
    expect(classifyLiveTranscriptError("Local Concierge returned an invalid completion")).toEqual({
      summary: "Local Concierge returned an unreadable response.",
      detail: "Local Concierge returned an invalid completion",
    });
  });

  it("formats local Concierge training-log samples into router input and decision items", () => {
    const items = trainingLogToThoughtItems(
      [
        {
          sampleId: "s-1",
          ts: 1000,
          source: "local_concierge",
          provider: "local",
          model: "qwen2.5-3b-instruct-q4_k_m",
          range: { fromSeq: 1, toSeq: 2 },
          unreadRows: [
            { seq: 1, dtMs: -1000, text: "Check the build status" },
            { seq: 2, dtMs: 0, text: "and report any errors" },
          ],
          decision: {
            action: "send",
            rationale: "Rows 1..2: direct build status request.",
            targetTabId: "tab-a",
            message: "Check the build status and report any errors",
            sourceRange: { fromSeq: 1, toSeq: 2 },
          },
          forwardId: "fwd-1",
          latencyMs: 1450,
        },
        {
          sampleId: "s-2",
          ts: 2000,
          source: "local_concierge",
          provider: "local",
          model: "qwen2.5-3b-instruct-q4_k_m",
          range: { fromSeq: 3, toSeq: 3 },
          unreadRows: [{ seq: 3, dtMs: 0, text: "pass the coffee please" }],
          decision: {
            action: "ignore",
            rationale: "Ignore: room chatter.",
            targetTabId: null,
            message: null,
            sourceRange: null,
          },
          forwardId: null,
          latencyMs: 420,
        },
      ],
      { "tab-a": "Dante" },
    );
    expect(items).toHaveLength(2);
    expect(items[0].type).toBe("decision");
    expect(items[0].label).toContain("SEND");
    expect(items[0].label).toContain("qwen2.5-3b-instruct-q4_k_m");
    expect(items[0].summary).toBe("Rows 1–2 → Dante");
    expect(items[0].content).toContain("Sent to router:");
    expect(items[0].content).toContain("[1] Check the build status");
    expect(items[0].content).toContain("Decision: send → Dante — Rows 1..2: direct build status request.");
    expect(items[0].content).toContain("Message: Check the build status and report any errors");

    const filtered = trainingLogToThoughtItems(
      [
        {
          sampleId: "s-1",
          ts: 1000,
          source: "local_concierge",
          provider: "local",
          model: "qwen",
          range: { fromSeq: 1, toSeq: 1 },
          unreadRows: [{ seq: 1, dtMs: 0, text: "Hi" }],
          decision: { action: "send", rationale: "Greeting", targetTabId: "tab-a", message: "Hi" },
          forwardId: "fwd-1",
        },
      ],
      { "tab-a": "Dante" },
      "fwd-1",
    );
    expect(filtered).toHaveLength(1);
    expect(filtered[0].id).toBe("s-1");

    const failureItems = trainingLogToThoughtItems(
      [
        {
          sampleId: "s-err-1",
          ts: 3000,
          source: "local_concierge",
          provider: "local",
          model: "qwen2.5-3b-instruct-q4_k_m",
          range: { fromSeq: 4, toSeq: 5 },
          unreadRows: [{ seq: 4, dtMs: 0, text: "Check Qwen wake failure" }],
          decision: {
            action: "error",
            rationale:
              "Local Concierge request failed (error sending request); managed runtime wake failed: managed runtime startup timed out while the local model was still loading",
            targetTabId: null,
            message: null,
            sourceRange: null,
          },
          error:
            "Local Concierge request failed (error sending request); managed runtime wake failed: managed runtime startup timed out while the local model was still loading",
          latencyMs: 22050,
        },
      ],
      { "tab-a": "Dante" },
    );
    expect(failureItems).toHaveLength(1);
    expect(failureItems[0].type).toBe("decision");
    expect(failureItems[0].label).toContain("FAILED");
    expect(failureItems[0].label).toContain("qwen2.5-3b-instruct-q4_k_m");
    expect(failureItems[0].content).toContain("Sent to router:");
    expect(failureItems[0].content).toContain("[4] Check Qwen wake failure");
    expect(failureItems[0].content).toContain("Failed: Couldn't reach the local Concierge model.");
    expect(failureItems[0].content).toContain("Details: Local Concierge request failed");

    const overriddenItems = trainingLogToThoughtItems(
      [
        {
          sampleId: "s-ovr-1",
          ts: 4000,
          source: "local_concierge",
          provider: "local",
          model: "qwen2.5-3b-instruct-q4_k_m",
          range: { fromSeq: 5, toSeq: 7 },
          unreadRows: [{ seq: 5, dtMs: 0, text: "В общем, нам надо запечь картинку" }],
          decision: {
            action: "send",
            rationale: "Model wanted to ignore; sent anyway because you pressed Send",
            targetTabId: "tab-a",
            message: "В общем, нам надо запечь картинку",
            sourceRange: { fromSeq: 5, toSeq: 7 },
          },
          overridden: true,
          originalDecision: {
            action: "ignore",
            rationale: "rows 1..7 are all empty or contain only filler words",
            targetTabId: null,
            message: null,
            sourceRange: null,
          },
          forwardId: "fwd-ovr-1",
          latencyMs: 378,
        },
      ],
      { "tab-a": "Lovelace" },
    );
    expect(overriddenItems).toHaveLength(1);
    expect(overriddenItems[0].label).toContain("SEND (OVERRIDDEN)");
    expect(overriddenItems[0].summary).toBe("Rows 5–7 → Lovelace");
    expect(overriddenItems[0].content).toContain(
      "Decision: send → Lovelace — Model wanted to ignore; sent anyway because you pressed Send",
    );
    expect(overriddenItems[0].content).toContain(
      "Model originally returned: ignore — rows 1..7 are all empty or contain only filler words",
    );

    const directItems = trainingLogToThoughtItems(
      [
        {
          sampleId: "s-dir-1",
          ts: 5000,
          source: "explicit_send",
          provider: "explicit_send",
          model: null,
          range: { fromSeq: 8, toSeq: 9 },
          unreadRows: [{ seq: 8, dtMs: 0, text: "Check the deploy logs" }],
          decision: {
            action: "send",
            rationale: "Direct send (Manual trigger).",
            targetTabId: "tab-a",
            message: "Check the deploy logs",
            sourceRange: { fromSeq: 8, toSeq: 9 },
          },
          forwardId: "fwd-dir-1",
          latencyMs: 3,
        },
      ],
      { "tab-a": "Lovelace" },
    );
    expect(directItems).toHaveLength(1);
    expect(directItems[0].label).toBe("SEND · Direct send · 3ms");
    expect(directItems[0].summary).toBe("Rows 8–9 → Lovelace");
  });

  it("routes detached window ready and trigger actions over the Tauri event bus to main", async () => {
    const handlers = new Map<string, Set<(event: { payload: unknown }) => void>>();
    const emitTo = vi.fn(async (target: string, event: string, payload: unknown) => {
      if (target !== "main") return;
      for (const fn of handlers.get(event) ?? []) {
        fn({ payload });
      }
    });
    const listen = async <T,>(event: string, handler: (e: { payload: T }) => void) => {
      let set = handlers.get(event);
      if (!set) {
        set = new Set();
        handlers.set(event, set);
      }
      const wrapped = handler as (e: { payload: unknown }) => void;
      set.add(wrapped);
      return () => {
        set.delete(wrapped);
      };
    };
    __setLiveTranscriptDetachedBusForTest({ emitTo, listen });

    const unsub = await subscribeDetachedLiveTranscriptEvents();
    const onReady = vi.fn();
    const onAction = vi.fn();
    const unregister = registerLiveTranscriptController("app_lt_detached", { onReady, onAction });

    // Remove local registration briefly to simulate emitting from the detached OS window process,
    // while main's controller receives via Tauri listen.
    unregister();
    const mainRegister = registerLiveTranscriptController("app_lt_other", {
      onReady: vi.fn(),
      onAction: vi.fn(),
    });
    // Re-register main controller right before bus delivers (simulating cross-window boundary).
    const deferredEvents: Array<() => void> = [];
    __setLiveTranscriptDetachedBusForTest({
      emitTo: async (target, event, payload) => {
        deferredEvents.push(() => {
          void emitTo(target, event, payload);
        });
      },
      listen,
    });
    notifyLiveTranscriptReady("app_lt_detached");
    dispatchLiveTranscriptAction("app_lt_detached", "live_transcript:trigger", {});

    const reReg = registerLiveTranscriptController("app_lt_detached", { onReady, onAction });
    for (const deliver of deferredEvents) deliver();

    expect(onReady).toHaveBeenCalledOnce();
    expect(onAction).toHaveBeenCalledWith("trigger", {});

    reReg();
    mainRegister();
    unsub();
  });
});
