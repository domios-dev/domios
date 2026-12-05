import { useEffect, useRef } from "react";
import { AccountRuntimeLoginActions } from "../../../../src/components/Terminal/AccountRuntimeLoginActions";
import { RecoveryDock, RecoveryScope } from "../../../../src/components/Terminal/recovery/RecoveryScope";
import type { AgentRuntimeState } from "../../../../src/lib/agentRuntimeState";
import { agentTab, CODEX, ProductProviders } from "../fixtures";
import { ChatShell, OnboardingStage, type StageTheme } from "../onboardingStage";
import { defineSpecimen } from "../types";

type Step = "signed-out" | "other-ways" | "browser" | "device";

// What the daemon publishes for Codex from its manifest (login.methods browser/device/apiKey, terminalCommand "codex login").
const SIGNED_OUT: AgentRuntimeState = {
  state: "degraded", epoch: 3, auth: "signedOut", loginMethods: ["browser", "device", "apiKey"], loginProviderName: "Codex", loginTerminal: true,
};
const HOUR = 3_600_000;

function runtimeState(step: Step): AgentRuntimeState {
  if (step === "browser") return { ...SIGNED_OUT, state: "loginPending", login: {
    status: "pending", loginId: "codex-login-browser", method: "browser", expiresAtMs: Date.now() + HOUR,
    url: "https://auth.openai.com/oauth/authorize?response_type=code&client_id=app_codex&redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fauth%2Fcallback&state=gallery",
  } };
  if (step === "device") return { ...SIGNED_OUT, state: "loginPending", login: {
    status: "pending", loginId: "codex-login-device", method: "device", expiresAtMs: Date.now() + HOUR,
    url: "https://auth.openai.com/codex/device", userCode: "K7QF-2MXD",
  } };
  return SIGNED_OUT;
}

function CodexSignIn({ theme, step, solo }: { theme: StageTheme; step: Step; solo: string }) {
  const tab = agentTab(`codex-sign-in-${step}`, { agent_type: CODEX.id, agent_session_model: CODEX.available_models[0]?.id, backing: { kind: "chat_backend" } as never });
  const state = runtimeState(step);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (step !== "other-ways") return;
    let attempts = 0;
    let timer = 0;
    // Open the alternatives through the card's own "Other ways" toggle.
    const open = () => {
      const toggle = Array.from(ref.current?.querySelectorAll<HTMLButtonElement>("button") ?? []).find((button) => button.textContent === "Other ways");
      if (toggle?.getAttribute("aria-expanded") === "false") toggle.click();
      else if (!toggle && attempts++ < 40) timer = window.setTimeout(open, 50);
    };
    open();
    return () => window.clearTimeout(timer);
  }, [step]);
  return <OnboardingStage theme={theme} solo={solo}>
    <ProductProviders tabs={[tab]}>
      <RecoveryScope>
        <div ref={ref} className="h-full w-full">
          <ChatShell bottom={<>
            {/* TabSessionChat mounts the sign-in dock here; RecoveryNotice portals it into the RecoveryDock below. */}
            <AccountRuntimeLoginActions tab={tab} variant="dock" tabId={tab.id} state={state} iconSvg={CODEX.icon_svg} providerId={CODEX.id} onCheck={() => undefined} />
            <RecoveryDock />
            <div className="h-6 shrink-0" aria-hidden="true" />
          </>} />
        </div>
      </RecoveryScope>
    </ProductProviders>
  </OnboardingStage>;
}

const STEPS: Array<[Step, string]> = [
  ["signed-out", "Signed out · Sign in, Other ways"],
  ["other-ways", "Other ways open"],
  ["browser", "Finish signing in in your browser"],
  ["device", "Device code"],
];

export default defineSpecimen({
  id: "codex-sign-in",
  title: "Codex sign-in in Chat",
  category: "Onboarding",
  where: "src/components/Terminal/AccountRuntimeLoginActions.tsx · RuntimeLoginActions.tsx (dock) · recovery/RecoveryNotice.tsx · recovery/RecoveryScope.tsx",
  stage: "full",
  notes: "The sign-in dock a signed-out Codex chat shows above the composer: Sign in plus Other ways (browser, code, API key, terminal), the pending browser sign-in (Open sign-in page, Send to my phone, Cancel) and the device-code variant. The runtime state mirrors what the daemon publishes from the Codex manifest.",
  Component: CodexSignIn,
  states: STEPS.flatMap(([step, label]) => (["dark", "light"] as const).map((theme) => ({
    id: `${theme}-${step}`,
    label: `${theme === "dark" ? "Dark" : "Light"} · ${label}`,
    props: { theme, step, solo: `${theme}-${step}` },
  }))),
});
