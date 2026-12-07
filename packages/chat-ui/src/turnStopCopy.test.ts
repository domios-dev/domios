import { describe, expect, it } from "vitest";
import { describeTurnStop, isBareTurnError } from "./turnStopCopy";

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
