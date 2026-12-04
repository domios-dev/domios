import { describe, expect, it } from "vitest";
import type { NormalizedChatMessage } from "@codeterm/chat-core";
import { lostMessage, lostTurnCard, type LostTurnInput } from "./lostTurn";

const lost = { id: "own:2000", session_id: "own", at_ms: 2000 };
const row = (type: NormalizedChatMessage["type"], at: number, content = "opaque"): NormalizedChatMessage =>
  ({ id: `${type}-${at}`, type, content, timestamp: new Date(at).toISOString() });
const asked = [row("user", 1000), row("assistant", 1500)];
const ready = { agent_session_id: "own", agent_booting: false, boot_stage: "agent_ready" as const };

function card(over: Partial<LostTurnInput> = {}) {
  const messages = over.messages ?? asked;
  return lostTurnCard({ lost, tab: ready, messages, working: false, dismissed: false, held: lostMessage(lost, asked), ...over });
}

describe("a turn lost to provider death", () => {
  it("offers the unanswered message once the same session is back", () => {
    expect(card()).toEqual({ resend: "opaque" });
  });

  it("shows nothing when no turn was in flight, or before the restart is ready", () => {
    expect(card({ lost: undefined })).toBeNull();
    expect(card({ tab: { ...ready, agent_booting: true } })).toBeNull();
    expect(card({ tab: { ...ready, agent_session_id: null } })).toBeNull();
  });

  it("shows nothing when the resumed provider continues the turn", () => {
    expect(card({ working: true })).toBeNull();
    expect(card({ messages: [...asked, row("assistant", 3000)] })).toBeNull();
  });

  it("still reports the loss after a fresh restart, with the message held from the dead session", () => {
    const tab = { ...ready, agent_session_id: "fresh" };
    expect(card({ tab, messages: [] })).toEqual({ resend: "opaque" });
    expect(card({ tab, messages: [], held: null })).toEqual({ resend: null });
  });

  it("clears on a newer user message or dismissal", () => {
    expect(card({ messages: [...asked, row("user", 3000)] })).toBeNull();
    expect(card({ messages: [...asked, { id: "optimistic", type: "user", content: "next" }] })).toBeNull();
    expect(card({ dismissed: true })).toBeNull();
  });

  it("never offers to reissue a routed frame", () => {
    const routed = [{ ...row("user", 1000), routing: { kind: "tab" } }];
    expect(card({ messages: routed, held: lostMessage(lost, routed) })).toEqual({ resend: null });
  });
});
