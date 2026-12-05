import { useEffect, useRef, useState } from "react";
import { AgentProviderPicker } from "../../../../src/components/AgentPicker/AgentProviderPicker";
import { FirstRunSetupProgress } from "../../../../src/components/AgentPicker/FirstRunSetupProgress";
import { AnalyticsNote, FirstRunErrorBlock } from "../../../../src/components/AgentPicker/FirstRunGeneralPicker";
import type { ProviderDescriptor, ProviderAvailability } from "../../../../src/lib/types";
import type { FirstRunPhase } from "../../../../src/lib/firstRunFlow";
import { OnboardingStage, type StageTheme } from "../onboardingStage";
import { defineSpecimen } from "../types";
import catalogue from "./first-run-providers.json";

// The Linux installers from each provider manifest: the failure stage is a machine without curl.
const INSTALL: Record<string, string> = {
  opencode: "curl -fsSL https://opencode.ai/install | bash",
  codex: "curl -fsSL https://chatgpt.com/codex/install.sh | CODEX_NON_INTERACTIVE=1 sh",
  claude: "curl -fsSL https://claude.ai/install.sh | bash",
};

function providers(availability: ProviderAvailability): ProviderDescriptor[] {
  return catalogue.map(({ id, display_name, badge, icon_svg, icon_color }) => ({
    schema_version: 1,
    id,
    display_name,
    badge,
    icon_svg,
    icon_color,
    transport: "pty",
    availability,
    install_command: INSTALL[id],
    general_agent_offer_when_absent: true,
    system_prompt_delivery: { cli_flag: "--system" },
    available_models: [],
    settings_schema: [],
    notifications_schema: [],
    supports_lazy_skills: false,
    has_hooks: false,
  }) as ProviderDescriptor);
}

const MISSING = providers("unavailable");
const INSTALLED = providers("available");
const FAILURE = "Claude Code installer exited with code 127: bash: curl: command not found";
const noop = () => undefined;

type Stage = "not-installed" | "installing" | "installed" | "failed";
type Props = { theme: StageTheme; stage: Stage; solo: string };

/** Selects Claude the way the owner would: one click on its card, once the picker has observed the list. */
function useChooseClaude(enabled: boolean) {
  const ref = useRef<HTMLDivElement>(null);
  const [chosen, setChosen] = useState(!enabled);
  useEffect(() => {
    if (!enabled) return;
    let attempts = 0;
    let timer = 0;
    const pick = () => {
      const card = ref.current?.querySelector<HTMLButtonElement>('[data-testid="agent-picker-card-claude"]');
      if (card && card.dataset.selected !== "yes") card.click();
      if (card?.dataset.selected === "yes") setChosen(true);
      else if (attempts++ < 40) timer = window.setTimeout(pick, 50);
    };
    pick();
    return () => window.clearTimeout(timer);
  }, [enabled]);
  return { ref, chosen };
}

function FirstRunState({ theme, stage, solo }: Props) {
  const list = stage === "installed" ? INSTALLED : MISSING;
  // The picker ignores card clicks while busy, so Claude is chosen first and the install starts after.
  const { ref, chosen } = useChooseClaude(stage !== "installed");
  const installing = stage === "installing" && chosen;
  const failed = stage === "failed";
  const phase: FirstRunPhase = installing ? "installing" : failed ? "failed" : "choosing";
  const failedProvider = failed ? list.find((provider) => provider.id === "claude") ?? null : null;
  return <OnboardingStage theme={theme} solo={solo}>
    {/* FirstRunGeneralPicker's own frame and children, fed the states useFirstRunStart reports (the hook needs a daemon). */}
    <div ref={ref} className="h-full w-full bg-[var(--ct-bg)]" data-testid="first-run-general-picker">
      <AgentProviderPicker
        headline="Welcome to Domios"
        subhead="Pick the agent that runs your General tab. You can change it later in Settings."
        providers={list}
        confirmLabel="Start General agent"
        busy={installing}
        retry={failed}
        onConfirm={noop}
        onInstall={noop}
        progress={installing ? "Installing harness…" : null}
        belowConfirm={<AnalyticsNote />}
      >
        <FirstRunSetupProgress phase={phase} />
        {failed && <FirstRunErrorBlock error={FAILURE} failedProvider={failedProvider ?? null} installFailed prerequisites={[{ binary: "curl", hint: "sudo apt install curl" }]} />}
      </AgentProviderPicker>
    </div>
  </OnboardingStage>;
}

const STAGES: Array<[Stage, string]> = [
  ["not-installed", "Not installed · Install Claude Code"],
  ["installing", "Installing harness…"],
  ["installed", "Installed · Start General agent"],
  ["failed", "Install failed · curl missing · Retry"],
];

export default defineSpecimen({
  id: "first-run-states",
  title: "Welcome · provider install states",
  category: "Onboarding",
  where: "src/components/AgentPicker/FirstRunGeneralPicker.tsx · AgentProviderPicker.tsx · ProviderCard.tsx · FirstRunSetupProgress.tsx · shared/ProviderPrerequisitesNotice.tsx",
  stage: "full",
  notes: "The welcome picker through a first install: every provider not installed (Claude selected, Install + Re-check), the harness installing (busy confirm, progress line, setup steps), all installed with Start General agent enabled, and an install that failed because curl is missing (error notice, prerequisite, manual command, Retry). The error block is FirstRunGeneralPicker's own composition; useFirstRunStart needs a daemon, so its outputs are passed as props.",
  Component: FirstRunState,
  states: STAGES.flatMap(([stage, label]) => (["dark", "light"] as const).map((theme) => ({
    id: `${theme}-${stage}`,
    label: `${theme === "dark" ? "Dark" : "Light"} · ${label}`,
    props: { theme, stage, solo: `${theme}-${stage}` },
  }))),
});
