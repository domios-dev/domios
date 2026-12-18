import { describe, expect, it } from "vitest";
import { installFailureReason, installNotice } from "./installFailure";

describe("why an update did not install", () => {
  it("names the program from an installer refusal by file and PID", () => {
    const refusal = "Domios installer preflight failed: Close the install-file holders and choose Retry: C:\\Program Files\\Tool\\scan.exe (PID 41).";
    expect(installFailureReason(refusal)).toBe("A program is still using Domios files: scan.exe (PID 41).");
  });

  it("names every holder from the check before shutdown, inside a wire document", () => {
    const wire = JSON.stringify({
      kind: "install_handoff_failed",
      message: "Update blocked by install-file holders: Editor (PID 7); Backup Agent (PID 9). Close these processes and choose Retry.",
    });
    expect(installFailureReason(wire)).toBe("Programs are still using Domios files: Editor (PID 7), Backup Agent (PID 9).");
  });

  it("replaces installer evidence with a sentence and keeps what the installer said", () => {
    const failed = (stage: string) => `Update failed: expected version 2.0.0, running version 1.0.0. ${stage} Evidence: C:\\data\\installer.json`;
    expect(installFailureReason(failed("Last installer stage: installer_call_returned. "))).toBe("The installer stopped before Domios was replaced.");
    expect(installFailureReason(failed("Last installer stage: installer_call_failed. access denied")))
      .toBe("The installer stopped before Domios was replaced: access denied");
  });

  it("offers no retry for a reinstall of the running build", () => {
    const same = JSON.stringify({ kind: "install_same_build", message: "opaque same build" });
    expect(installNotice(same)).toMatchObject({ reason: "opaque same build", retry: false });
    expect(installNotice("opaque failure").retry).toBe(true);
    expect(installNotice(same).title).not.toBe(installNotice("opaque failure").title);
  });

  it("keeps an unknown cause and never answers with nothing", () => {
    expect(installFailureReason("The installer stopped with exit code 2.")).toBe("The installer stopped with exit code 2.");
    expect(installFailureReason("  ")).toBe("No reason was reported.");
  });
});
