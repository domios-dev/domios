import { describe, expect, it } from "vitest";
import { describeTurnStop, isBareTurnError, isOwnerTurnStop, ownerStopEchoIds } from "./turnStopCopy";

describe("describeTurnStop", () => {
  it("turns runtime budget errors into plain copy with a next step and keeps the raw reason as detail", () => {
    const copy = describeTurnStop("Error: token budget exhausted");
    expect(copy.title).toBe("Token budget for this turn used up");
    expect(copy.hint).toMatch(/Continue/);
    expect(copy.detail).toBe("token budget exhausted");
    expect(copy.continuable).toBe(true);
  });
  it("maps provider stop reasons and refusals", () => {
    expect(describeTurnStop("", "max_tokens").title).toBe("Stopped at output limit");
    expect(describeTurnStop("", "refusal")).toEqual({ title: "Agent refused this request", continuable: false });
    expect(describeTurnStop("context window exceeded").continuable).toBe(false);
  });
  it("keeps unknown reasons as they are", () => {
    expect(describeTurnStop("Model went fishing")).toEqual({ title: "Model went fishing", continuable: false });
  });
  it("unwraps host turn-request wrappers to show the runtime's own words and says plainly when none was given", () => {
    expect(describeTurnStop("Turn completion reply failed: Provider refused: connect ECONNREFUSED 127.0.0.1:18084", "provider_refused"))
      .toEqual({ title: "connect ECONNREFUSED 127.0.0.1:18084", continuable: false });
    expect(describeTurnStop("Turn completion reply failed: Provider refused: ", "provider_refused"))
      .toEqual({ title: "Turn failed — runtime gave no reason", continuable: false });
    expect(describeTurnStop("", "error"))
      .toEqual({ title: "Turn failed — runtime gave no reason", continuable: false });
    expect(describeTurnStop("Response interrupted"))
      .toEqual({ title: "Response interrupted — runtime gave no reason", hint: "Continue to try again.", continuable: true });
    expect(describeTurnStop("Error: Response interrupted (socket hang up)"))
      .toEqual({ title: "Response was interrupted", hint: "Continue to try again.", detail: "socket hang up", continuable: true });
    expect(describeTurnStop("Response interrupted: upstream closed"))
      .toEqual({ title: "Response was interrupted", hint: "Continue to try again.", detail: "upstream closed", continuable: true });
    expect(isBareTurnError("Error: Response interrupted (socket hang up)")).toBe(true);
  });
  it("recognises only bare runtime errors as stop notices, not ordinary prose", () => {
    expect(isBareTurnError("Error: token budget exhausted")).toBe(true);
    expect(isBareTurnError("Error: something unrelated")).toBe(false);
    expect(isBareTurnError("The token budget exhausted error happens when…")).toBe(false);
  });
});

describe("owner stops", () => {
  it("knows a Stop the person pressed from a runtime fault", () => {
    expect(isOwnerTurnStop("Turn cancelled by owner.")).toBe(true);
    expect(isOwnerTurnStop("Error: Turn canceled by user")).toBe(true);
    expect(isOwnerTurnStop(undefined, "user_cancelled")).toBe(true);
    expect(isOwnerTurnStop("Response interrupted")).toBe(false);
    expect(isOwnerTurnStop("token budget exhausted")).toBe(false);
  });

  it("hides only the interrupted echo next to the owner's stop", () => {
    const stop = (id: string, content: string) => ({ id, type: "system", systemSubtype: "turn_stop_reason", content });
    const rows = [
      stop("old", "Response interrupted"),
      { id: "u", type: "user", content: "go on" },
      stop("owner", "Turn cancelled by owner."),
      { id: "note", type: "system", content: "System · CLI" },
      stop("echo", "Response interrupted"),
      { id: "a", type: "assistant", content: "Next answer." },
      stop("later", "Response interrupted"),
    ];
    expect([...ownerStopEchoIds(rows)]).toEqual(["echo"]);
    expect([...ownerStopEchoIds([{ id: "e", type: "assistant", content: "Error: Response interrupted" }, stop("o", "Turn cancelled by owner.")])]).toEqual(["e"]);
  });
});
