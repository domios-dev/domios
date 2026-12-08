import { describe, expect, it } from "vitest";
import { providerCompatibilityHint, installerShellLanguage, missingInstallerPrerequisites, prerequisiteGuidance, providerCliPresentation, providerCliView, type ProviderCliStatus } from "./providerCli";

const base: ProviderCliStatus = { required: true, installed: null, binary: "tool", resolved_path: null, availability: "unknown", searched: [], installer: "opaque installer", updater: null };
describe("provider CLI presentation", () => {
  it("shows only observed missing prerequisite runners", () => {
    const missing = { binary: "runner", installed: false, hint: "opaque setup guidance" };
    expect(missingInstallerPrerequisites({ ...base, installer_prerequisites: [missing, { ...missing, binary: "present", installed: true }, { ...missing, binary: "unknown", installed: null }] })).toEqual([missing]);
    expect(missingInstallerPrerequisites(null)).toEqual([]);
  });
  it("keeps missing and unknown separate and gates install on the command", () => {
    expect(providerCliPresentation(base).state).toBe("unknown");
    expect(providerCliPresentation({ ...base, installed: false }).state).toBe("missing");
    expect(providerCliPresentation({ ...base, installed: true }).canInstall).toBe(false);
    expect(providerCliPresentation({ ...base, installed: false, installer: null }).canInstall).toBe(false);
    expect(providerCliPresentation({ ...base, installed: false }).canInstall).toBe(true);
  });
  it("chat backends need no install even without an observed binary", () => {
    expect(providerCliPresentation({ ...base, required: false }).state).toBe("none");
    expect(providerCliPresentation({ ...base, required: false }).canInstall).toBe(false);
  });
});

describe("provider CLI view", () => {
  const prerequisite = { binary: "runner", installed: false, hint: "opaque hint" };
  it("an installed CLI carries its version and keeps the path as a hint, with no install command", () => {
    const view = providerCliView({ ...base, installed: true, detected_version: " 1.2.3 ", resolved_path: "/opaque/tool", installer_prerequisites: [prerequisite] }, null);
    expect(view).toMatchObject({ state: "installed", version: "1.2.3", pathHint: "/opaque/tool", canInstall: false, canRecheck: false, installCommand: null, prerequisites: [] });
  });
  it("a missing CLI offers its install command once with the missing prerequisites", () => {
    const view = providerCliView({ ...base, installed: false, installer_prerequisites: [prerequisite, { ...prerequisite, binary: "present", installed: true }] }, null);
    expect(view).toMatchObject({ state: "missing", canInstall: true, canRecheck: false, installCommand: "opaque installer", version: null, pathHint: null });
    expect(view.prerequisites).toEqual([{ binary: "runner", hint: "opaque hint" }]);
  });
  it("only an unknown status offers a re-check, including a failed probe", () => {
    expect(providerCliView(base, null)).toMatchObject({ state: "unknown", canRecheck: true, installCommand: null });
    expect(providerCliView(null, "opaque failure")).toMatchObject({ state: "unknown", canRecheck: true, canInstall: false });
    expect(providerCliView(null, null)).toMatchObject({ state: "checking", canRecheck: false, canInstall: false });
  });
  it("labels the install command with the shell it runs in", () => {
    expect(installerShellLanguage("irm https://example.invalid/install.ps1 | iex")).toBe("powershell");
    expect(installerShellLanguage("if (Get-Command npm -ErrorAction SilentlyContinue) { npm install -g pkg }")).toBe("powershell");
    expect(installerShellLanguage("Invoke-WebRequest -Uri https://example.invalid/install.ps1 -OutFile $s")).toBe("powershell");
    expect(installerShellLanguage("curl -fsSL https://example.invalid/install.sh | sh")).toBe("bash");
  });
  it("extracts official HTTPS install routes and remediation commands from prerequisite hints", () => {
    expect(prerequisiteGuidance({
      binary: "npm",
      hint: "Install npm using https://nodejs.org/en/download, then rerun the manifest command.",
    })).toMatchObject({
      binary: "npm",
      installUrl: "https://nodejs.org/en/download",
      installHostPath: "nodejs.org/en/download",
      remediationCommand: null,
    });
    expect(prerequisiteGuidance({
      binary: "PowerShell script execution",
      hint: "Unsigned PowerShell scripts are disabled. To allow them, run Set-ExecutionPolicy -Scope CurrentUser RemoteSigned in Windows PowerShell, then Re-check.",
    })).toMatchObject({
      installUrl: null,
      remediationCommand: "Set-ExecutionPolicy -Scope CurrentUser RemoteSigned",
      remediationLanguage: "powershell",
    });
    expect(prerequisiteGuidance({
      binary: "tool",
      hint: "Install tool using http://insecure.example/install",
    }).installUrl).toBeNull();
  });
});

describe("provider compatibility hint", () => {
  const installed = { ...base, installed: true, detected_version: "1.20.0" };
  it("keeps unsupported versions visible without claiming verified support", () => {
    const hint = providerCompatibilityHint({ ...installed, compatibility: { verdict: "unknown", reasons: ["version_not_declared"] } });
    expect(hint).toContain(installed.detected_version);
    expect(hint).not.toBeNull();
    expect(providerCliView({ ...installed, compatibility: { verdict: "unknown", reasons: ["version_not_declared"] } }, null).compatibilityHint).toBe(hint);
    expect(providerCompatibilityHint({ ...installed, compatibility: { verdict: "breaking", reasons: ["sqlite_schema_conversion"] } })).not.toBe(hint);
    expect(providerCompatibilityHint({ ...installed, detected_version: null, compatibility: { verdict: "unknown", reasons: ["version_unknown"] } })).not.toBeNull();
  });
  it("stays quiet for supported, undeclared, missing and backend CLIs", () => {
    for (const status of [null, base, installed,
      { ...installed, compatibility: { verdict: "supported" as const, reasons: [] } },
      { ...installed, compatibility: { verdict: "unknown" as const, reasons: ["undeclared_capability" as const] } },
      { ...installed, required: false, compatibility: { verdict: "unknown" as const, reasons: [] } },
    ]) expect(providerCompatibilityHint(status)).toBeNull();
  });
});

describe("launch profile readiness", () => {
  it("shows ready profiles without a fictitious CLI or installer", () => {
    const status = { ...base, required: false, installed: true, binary: null, installer: null,
      launch_profiles: [{ id: "installed", installed: true, package_version: null, latest_package_version: null }, { id: "missing", installed: false, package_version: null, latest_package_version: null }] };
    expect(providerCliView(status, null)).toMatchObject({
      state: "installed", label: "1 of 2 launch profiles ready", canInstall: false, canRecheck: true,
      installCommand: null, compatibilityHint: null,
    });
  });
  it("distinguishes missing and unknown profiles and never offers a CLI installer", () => {
    for (const [installed, state, label] of [
      [false, "missing", "No launch profiles ready"],
      [null, "unknown", "Launch profile readiness unknown"],
    ] as const) {
      const status = { ...base, required: false, installed, launch_profiles: [{ id: "profile", installed, package_version: null, latest_package_version: null }] };
      expect(providerCliView(status, null)).toMatchObject({ state, label, canInstall: false, canRecheck: true });
    }
  });
});
