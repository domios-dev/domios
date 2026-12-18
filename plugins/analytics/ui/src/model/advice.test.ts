import { describe, expect, it } from "vitest";
import { adviceStatus, adviceView } from "./advice";

const run = (id: string, started_at: number, status: string, summary: string | null) => ({
  run_id: id, started_at, finished_at: null, status, summary,
});

describe("advice view", () => {
  it("maps cron statuses to running, success and failed", () => {
    expect(adviceStatus("Running")).toBe("running");
    expect(adviceStatus("AwaitingOwnerPrompt")).toBe("running");
    expect(adviceStatus("Success")).toBe("success");
    expect(adviceStatus("Failed")).toBe("failed");
    expect(adviceStatus("Cancelled")).toBe("failed");
  });

  it("lists runs newest first with their report text and flags a running one", () => {
    const view = adviceView({
      kind: "runs",
      runs: [run("a", 1, "Success", " SILENT: none "), run("b", 2, "Running", null)],
    });
    expect(view).toEqual({
      kind: "runs",
      running: true,
      rows: [
        { id: "b", startedAtMs: 2, status: "running", text: "" },
        { id: "a", startedAtMs: 1, status: "success", text: "SILENT: none" },
      ],
    });
  });

  it("separates no answer, a refusal and no runs", () => {
    expect(adviceView(null).kind).toBe("loading");
    expect(adviceView({ kind: "unavailable" }).kind).toBe("host_unavailable");
    expect(adviceView({ kind: "refused", message: "schedule is not enabled" })).toEqual({
      kind: "refused",
      message: "schedule is not enabled",
    });
    expect(adviceView({ kind: "runs", runs: [] }).kind).toBe("empty");
  });
});
