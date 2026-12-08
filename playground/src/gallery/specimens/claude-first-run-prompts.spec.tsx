import type { NormalizedChatMessage } from "@codeterm/chat-core";
import { MessageBubble } from "@codeterm/chat-ui";
import { AgentStateIndicator } from "../../../../src/components/Terminal/AgentStateIndicator";
import { extractScreenExcerpt, PtyMidSessionWaitingCard, PtyStartupWaitingCard } from "../../../../src/components/Terminal/PtyPromptCard";
import { TabStatusLineModelPicker } from "../../../../src/components/Terminal/StatusLineModelPicker";
import { tabActivity } from "../../../../src/lib/tabActivity";
import type { PendingPrompt, Tab } from "../../../../src/lib/types";
import { claudeFirstRunPrompt, claudeOAuthScreen } from "../../../../plugins/provider-claude/src/firstRun";
import themeScreen from "../../../../plugins/provider-claude/tests/fixtures/first-run/theme.txt?raw";
import loginScreen from "../../../../plugins/provider-claude/tests/fixtures/first-run/login.txt?raw";
import oauthScreen from "../../../../plugins/provider-claude/tests/fixtures/first-run/oauth.txt?raw";
import { agentTab, CLAUDE, ProductProviders } from "../fixtures";
import { ChatShell, OnboardingStage, type StageTheme } from "../onboardingStage";
import { defineSpecimen } from "../types";

const noop = () => undefined;

/** The provider plugin's own parser turns its fixture screens into the prompt the daemon publishes. */
function parsed(screen: string): PendingPrompt {
  const prompt = claudeFirstRunPrompt(screen)!.prompt;
  return { question: prompt.question, options: prompt.options.map(([label, value]) => ({ label, value })) };
}

const OAUTH = claudeOAuthScreen(oauthScreen)!;
// An unrecognised screen: a long question with no choices Domios can offer, so it is answered in the terminal.
const UNKNOWN_SCREEN = [
  "Claude Code can be used with your Claude subscription or billed based on API usage through your Console account.",
  "",
  "Do you trust the files in this folder?",
  "/Developer/codeterm",
  "Claude Code may read, write or execute files contained in this directory.",
  "Press Enter to continue · Esc to exit",
].join("\n");

type Step = "theme" | "login" | "oauth" | "terminal" | "waiting";

function claudeTab(step: Step): Tab {
  if (step === "waiting") return agentTab("claude-first-run-waiting", {
    agent_type: CLAUDE.id, boot_stage: "agent_ready", pending_prompt_kind: "provider",
    pending_prompt: { question: UNKNOWN_SCREEN, options: [] }, agent_state: { state: "question" },
  });
  const base = { agent_type: CLAUDE.id, boot_stage: "awaiting_owner_prompt" as const, agent_booting: true, pending_prompt_kind: "provider" as const };
  if (step === "theme") return agentTab("claude-first-run-theme", { ...base, pending_prompt: parsed(themeScreen) });
  if (step === "login") return agentTab("claude-first-run-login", { ...base, pending_prompt: parsed(loginScreen) });
  if (step === "oauth") return agentTab("claude-first-run-oauth", {
    ...base,
    pending_prompt: { question: OAUTH.prompt.question, options: OAUTH.prompt.options.map(([label, value]) => ({ label, value })) },
    pending_prompt_text_entry: true,
    pending_prompt_link: OAUTH.link,
  });
  return agentTab("claude-first-run-terminal", { ...base, pending_prompt: { question: UNKNOWN_SCREEN, options: [] } });
}

const SCREENS: Record<Step, string> = { theme: themeScreen, login: loginScreen, oauth: oauthScreen, terminal: UNKNOWN_SCREEN, waiting: UNKNOWN_SCREEN };

const TRANSCRIPT: NormalizedChatMessage[] = [
  { id: "claude-waiting-user", type: "user", content: "Set up the repo and run the tests." },
  { id: "claude-waiting-agent", type: "assistant", content: "I'll start by checking the workspace. Claude Code needs your answer in its terminal before it can read this folder." },
];

function ClaudePrompt({ theme, step, solo }: { theme: StageTheme; step: Step; solo: string }) {
  const tab = claudeTab(step);
  const waiting = step === "waiting";
  const screen = { excerpt: extractScreenExcerpt(SCREENS[step]), pid: 48211, capturedAtMs: Date.now() };
  if (waiting) {
    // Mid-session: TabSessionChat ends the transcript with the waiting card, and the status tab above the composer
    // summarises the long prompt as "Waiting for your answer".
    return <OnboardingStage theme={theme} solo={solo}>
      <ProductProviders tabs={[tab]}>
        <ChatShell
          transcript={<div data-testid="onboarding-waiting-transcript">
            {TRANSCRIPT.map((message) => <MessageBubble key={message.id} message={message} />)}
            <PtyMidSessionWaitingCard tab={tab} providerName={CLAUDE.display_name} screen={screen} onOpenTerminal={noop} />
          </div>}
          bottom={<div className="relative h-4 shrink-0"><div className="ct-composer-status w-full" data-testid="onboarding-status-row">
            <AgentStateIndicator activity={tabActivity(tab)} providerName={CLAUDE.display_name} model={tab.agent_session_model}
              className="ct-composer-lane mx-auto w-full" onOpenTerminal={noop}
              renderIdentity={(label) => <TabStatusLineModelPicker tab={tab} label={label} />} />
          </div></div>}
        />
      </ProductProviders>
    </OnboardingStage>;
  }
  return <OnboardingStage theme={theme} solo={solo}>
    <ProductProviders tabs={[tab]}>
      <ChatShell
        overlay={<div className="absolute inset-0 z-20 flex items-center justify-center overflow-auto bg-[var(--ct-bg)] px-4">
          <PtyStartupWaitingCard
            tab={tab}
            providerName={CLAUDE.display_name}
            prompt={tab.pending_prompt ?? null}
            knownPrompt={step !== "terminal"}
            screen={screen}
            onOpenTerminal={noop}
          />
        </div>}
      />
    </ProductProviders>
  </OnboardingStage>;
}

const STEPS: Array<[Step, string]> = [
  ["theme", "Theme choice"],
  ["login", "Login method choice"],
  ["oauth", "OAuth · link, code, Back"],
  ["terminal", "Unrecognised prompt · answer in terminal"],
  ["waiting", "Mid-session · Waiting for your answer"],
];

export default defineSpecimen({
  id: "claude-first-run-prompts",
  title: "Claude first-run prompts in Chat",
  category: "Onboarding",
  where: "src/components/Terminal/PtyPromptCard.tsx · PtyStartupWaitingCard · PtyPromptTextEntry.tsx · ChatSetupState.tsx · AgentStateIndicator.tsx",
  stage: "full",
  notes: "Claude Code's first launch as Chat shows it: the theme and login-method choice cards, the OAuth card (sign-in link, Open sign-in page, Copy link, Sign-in code + Paste code, Back), an unrecognised startup prompt the owner answers in the terminal, and the same long prompt mid-session, where the card closes the transcript and the status tab reads Waiting for your answer (during startup the setup overlay covers the status tab). Prompts come from the provider plugin's parser over its own first-run fixture screens.",
  Component: ClaudePrompt,
  states: STEPS.flatMap(([step, label]) => (["dark", "light"] as const).map((theme) => ({
    id: `${theme}-${step}`,
    label: `${theme === "dark" ? "Dark" : "Light"} · ${label}`,
    props: { theme, step, solo: `${theme}-${step}` },
  }))),
});
