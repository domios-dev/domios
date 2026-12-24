import { describe, expect, it } from "vitest";
import { DETAILS_MARKER, OWNER_MARKER, splitAdviceText } from "./adviceSections";

describe("splitAdviceText", () => {
  it("splits the owner summary from the machine details", () => {
    const text = `Message for the owner:\n${OWNER_MARKER}\nPlain words.\n${DETAILS_MARKER}\nworker n=6 keep`;
    expect(splitAdviceText(text)).toEqual({ summary: "Plain words.", details: "Message for the owner:\n\nworker n=6 keep" });
  });

  it("puts a run without markers wholly in details", () => {
    expect(splitAdviceText("SILENT: all optimal")).toEqual({ summary: "", details: "SILENT: all optimal" });
  });

  it("treats markers in the wrong order or half a pair as the old format", () => {
    const reversed = `${DETAILS_MARKER}\na\n${OWNER_MARKER}\nb`;
    expect(splitAdviceText(reversed).summary).toBe("");
    expect(splitAdviceText(`${OWNER_MARKER}\nonly`).details).toBe(`${OWNER_MARKER}\nonly`);
  });
});
