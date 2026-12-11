import type { NormalizedChatMessage } from "@codeterm/chat-core";
import { MessageBubble } from "@codeterm/chat-ui";
import { classifiedTurnError } from "../../../../plugins/provider-opencode/src/turnErrors";
import { ChatShell, OnboardingStage, type StageTheme } from "../onboardingStage";
import { defineSpecimen } from "../types";

type Step = "cold-start" | "error";

const USER: NormalizedChatMessage = { id: "opencode-first-user", type: "user", content: "Hi! Can you look at the failing test in src/lib?" };
// The daemon's cold-start row: a `status` chat item whose text is cold_start_text(display_name) in turn_requests.rs.
const COLD_START: NormalizedChatMessage = { id: "opencode-thread:cold-start:1", type: "status", content: "OpenCode is starting its first session…" };

// The provider plugin classifies a rejected OpenCode Console key into the api_error row with its remediation.
const FAILURE = classifiedTurnError({
  name: "APIError",
  data: { message: "Invalid API key", statusCode: 401, providerID: "opencode", isRetryable: false, responseBody: "{\"error\":{\"code\":\"invalid_api_key\",\"message\":\"Invalid API key\"}}" },
}, "opencode/big-pickle", "Provider API error");
const ERROR: NormalizedChatMessage = {
  id: "opencode-turn-1:error", type: "system", systemSubtype: "api_error", content: FAILURE.content,
  ...(FAILURE.remediation ? { toolInput: { remediation: FAILURE.remediation } } : {}),
} as NormalizedChatMessage;

function OpencodeChat({ theme, step, solo }: { theme: StageTheme; step: Step; solo: string }) {
  const rows = step === "cold-start" ? [USER, COLD_START] : [USER, ERROR];
  return <OnboardingStage theme={theme} solo={solo}>
    <ChatShell transcript={<div data-testid="onboarding-opencode-rows">
      {rows.map((message) => <MessageBubble key={message.id} message={message} onContinueTurn={() => undefined} onRunCommand={() => undefined} />)}
    </div>} />
  </OnboardingStage>;
}

export default defineSpecimen({
  id: "opencode-chat-notices",
  title: "OpenCode first turn in Chat",
  category: "Onboarding",
  where: "packages/chat-ui/src/MessageBubble.tsx (status row, api_error) · packages/chat-ui/src/ProviderErrorNotice.tsx · plugins/provider-opencode/src/turnErrors.ts",
  stage: "full",
  notes: "OpenCode's first turn: the cold-start status row the daemon posts while the first session starts, then a provider error the OpenCode plugin classifies (a rejected Console key) with its commands and Retry.",
  Component: OpencodeChat,
  states: ([["cold-start", "Starting its first session…"], ["error", "Provider error · Retry"]] as const).flatMap(([step, label]) =>
    (["dark", "light"] as const).map((theme) => ({
      id: `${theme}-${step}`,
      label: `${theme === "dark" ? "Dark" : "Light"} · ${label}`,
      props: { theme, step, solo: `${theme}-${step}` },
    }))),
});
