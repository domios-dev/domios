import { describe, expect, it } from "vitest";
import {
  mapAttachBridgePayload,
  mapFeedbackBridgePayload,
  mapFocusTabBridgePayload,
  mapLoadThoughtsBridgePayload,
  mapMoveHistoryBridgePayload,
  mapRouteBridgePayload,
  mapSaveBridgePayload,
  mapSetAutoResumeBridgePayload,
  mapStartBridgePayload,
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
  });
});
