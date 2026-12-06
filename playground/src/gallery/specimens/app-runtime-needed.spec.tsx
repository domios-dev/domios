import { AppRuntimeNeededCard, type AppRuntimeCardView } from "../../../../src/components/Apps/AppRuntimeNeededCard";
import type { AppRuntimeRequirement } from "../../../../src/lib/workspaceAppsTypes";
import { OnboardingStage, type StageTheme } from "../onboardingStage";
import { defineSpecimen } from "../types";

const noop = () => undefined;
const missing: AppRuntimeRequirement = { runtime: "node", min_version: "22.14.0", found_version: null, install_supported: true };

type Step = "needed" | "too-old" | "manual" | "installing" | "failed" | "starting";

const SCENES: Record<Step, { requirement: AppRuntimeRequirement; view: AppRuntimeCardView }> = {
  needed: { requirement: missing, view: { kind: "needed" } },
  "too-old": { requirement: { ...missing, found_version: "18.19.0" }, view: { kind: "needed" } },
  manual: { requirement: { ...missing, install_supported: false }, view: { kind: "needed" } },
  installing: { requirement: missing, view: { kind: "installing", phase: "installing", outputTabId: "install-tab" } },
  failed: { requirement: missing, view: { kind: "failed", reason: "Windows asked for administrator approval and it was declined.", detail: "winget install OpenJS.NodeJS.LTS\nInstaller failed with exit code: 1602 (user cancelled)" } },
  starting: { requirement: missing, view: { kind: "starting" } },
};

function RuntimeGate({ theme, step, solo }: { theme: StageTheme; step: Step; solo: string }) {
  const scene = SCENES[step];
  // The card inside an app window's body, as the app view renders it while the backend waits for Node.js.
  return <OnboardingStage theme={theme} solo={solo} height={560}>
    <div className="relative h-full w-full">
      <div className="workspace-app-runtime-gate">
        <AppRuntimeNeededCard appTitle="Video Studio" appIcon="film" requirement={scene.requirement} view={scene.view}
          onInstall={noop} onRecheck={noop} onShowOutput={noop} />
      </div>
    </div>
  </OnboardingStage>;
}

const STATES: Array<[Step, string]> = [
  ["needed", "Node.js missing · Install"],
  ["too-old", "Node.js too old"],
  ["manual", "No automatic install on this platform"],
  ["installing", "Installing"],
  ["failed", "Install failed · Retry"],
  ["starting", "Installed · starting the studio"],
];

export default defineSpecimen({
  id: "app-runtime-needed",
  title: "Studio needs Node.js",
  category: "Onboarding",
  where: "src/components/Apps/AppRuntimeNeededCard.tsx · WorkspaceAppView.tsx (runtime gate) · src/lib/appRuntimeInstall.ts",
  stage: "full",
  notes: "When a studio's backend needs Node.js 22.14.0 or newer and it is missing or too old, the app window shows one calm card: what and why in a sentence, Install Node.js, and the manual route. Installing shows its steps; once installed the studio starts by itself; a failure says why in plain words with Retry and the manual link.",
  Component: RuntimeGate,
  states: STATES.flatMap(([step, label]) => (["dark", "light"] as const).map((theme) => ({
    id: `${theme}-${step}`,
    label: `${theme === "dark" ? "Dark" : "Light"} · ${label}`,
    props: { theme, step, solo: `${theme}-${step}` },
  }))),
});
