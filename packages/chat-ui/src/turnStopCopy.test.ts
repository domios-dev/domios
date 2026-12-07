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
