import { BrowserNeededCard } from "../../../../src/components/Surface/BrowserNeededCard";
import { BrowserChoiceCard } from "../../../../src/components/Settings/BrowserChoiceCard";
import type { RuntimeInstallView } from "../../../../src/components/shared/RuntimeInstallCard";
import type { BrowserRuntimeState, NeedsBrowser } from "../../../../src/lib/browserRuntime";
import { answerDaemon, OnboardingStage, type StageTheme } from "../onboardingStage";
import { defineSpecimen } from "../types";

const noop = () => undefined;
const missing: NeedsBrowser = { reason: "missing", installSupported: true };

type Step = "missing" | "manual" | "custom" | "installing" | "failed" | "starting" | "settings";

const CARDS: Record<Exclude<Step, "settings">, { needs: NeedsBrowser; view: RuntimeInstallView }> = {
  missing: { needs: missing, view: { kind: "needed" } },
  manual: { needs: { ...missing, installSupported: false }, view: { kind: "needed" } },
  custom: { needs: { reason: "custom_path_missing", installSupported: false, customPath: "D:\\Tools\\Chromium\\chrome.exe" }, view: { kind: "needed" } },
  installing: { needs: missing, view: { kind: "installing", phase: "downloading" } },
  failed: { needs: missing, view: { kind: "failed", reason: "The download stopped: this computer looks offline.", detail: "GET https://storage.googleapis.com/chrome-for-testing-public/… net::ERR_INTERNET_DISCONNECTED" } },
  starting: { needs: missing, view: { kind: "starting" } },
};

const RUNTIME: BrowserRuntimeState = {
  status: "ready",
  choice: "auto",
  active: { kind: "edge", path: "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe", version: "131.0.2903" },
  detected: [{ kind: "edge", path: "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe", version: "131.0.2903" }],
  bundled: { installed: false, version: null, install_supported: true },
  custom_path: null,
};

function BrowserRuntime({ theme, step, solo }: { theme: StageTheme; step: Step; solo: string }) {
  if (step === "settings") {
    answerDaemon("/api/browser/runtime", () => RUNTIME);
    return <OnboardingStage theme={theme} solo={solo} height={520}>
      <div className="mx-auto w-full max-w-[640px] p-8"><BrowserChoiceCard /></div>
    </OnboardingStage>;
  }
  const scene = CARDS[step];
  // The card where the Browser's page would be, as the Browser surface renders it while no browser is usable.
  return <OnboardingStage theme={theme} solo={solo} height={560}>
    <div className="flex h-full w-full flex-col">
      <div className="ct-surface-runtime-gate">
        <BrowserNeededCard needs={scene.needs} view={scene.view} onInstall={noop} onRecheck={noop} onUseAutomatic={noop} />
      </div>
    </div>
  </OnboardingStage>;
}

const STATES: Array<[Step, string]> = [
  ["missing", "No browser · Install"],
  ["manual", "No automatic install"],
  ["custom", "Chosen path missing"],
  ["installing", "Installing"],
  ["failed", "Install failed · Retry"],
  ["starting", "Installed · opening the page"],
  ["settings", "Settings · Browser choice"],
];

export default defineSpecimen({
  id: "browser-runtime",
  title: "Browser needs a browser",
  category: "Onboarding",
  where: "src/components/Surface/BrowserNeededCard.tsx · shared/RuntimeInstallCard.tsx · Settings/BrowserChoiceCard.tsx · src/lib/browserRuntime.ts",
  stage: "full",
  notes: "When no usable browser is on the machine the Browser surface shows the shared install card (the Node card's family): Install browser adds Domios's private Chrome for Testing, Get Google Chrome is the manual route, and a vanished custom path offers Use Automatic. Settings › Browser picks Automatic, this computer's browser, the Domios browser, or a path.",
  Component: BrowserRuntime,
  states: STATES.flatMap(([step, label]) => (["dark", "light"] as const).map((theme) => ({
    id: `${theme}-${step}`,
    label: `${theme === "dark" ? "Dark" : "Light"} · ${label}`,
    props: { theme, step, solo: `${theme}-${step}` },
  }))),
});
