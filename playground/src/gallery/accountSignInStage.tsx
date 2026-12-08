import { useEffect, useRef } from "react";
import { AccountTray } from "../../../src/components/Titlebar/AccountTray";
import { ProductProviders } from "./fixtures";
import { answerDaemon, OnboardingStage, type StageTheme } from "./onboardingStage";
import { PinnedMenu } from "./stageTools";

export type AccountScenario = "pending" | "failed";

const ATTEMPT = "att-gallery-1";
const SIGN_IN_URL = "https://domios.app/auth/desktop?attempt=att-gallery-1&code_challenge=Q2xhdWRlR2FsbGVyeUNoYWxsZW5nZQ&redirect_uri=http%3A%2F%2F127.0.0.1%3A7686%2Fapi%2Faccount%2Fcallback";
const SIGNED_OUT = { provider: "domios", identity: null, session_only: false, purchases_enabled: false, cloud_machines_enabled: false };

/** The daemon answers for one scenario; a specimen shows one scenario, so its states share these routes. */
export function answerAccountDaemon(scenario: AccountScenario) {
  answerDaemon("/api/account/status", () => scenario === "pending"
    ? { ...SIGNED_OUT, pending: true, login_attempt_id: ATTEMPT, last_sign_in_failure: null }
    : { ...SIGNED_OUT, pending: false, login_attempt_id: ATTEMPT, last_sign_in_failure: { stage: "callback", error: "invalid_callback" } });
  answerDaemon(`/api/account/login/${ATTEMPT}`, () => ({ attempt_id: ATTEMPT, url: SIGN_IN_URL, browser_failed: true }));
  answerDaemon("/api/account/callback", () => new Response(JSON.stringify({ error: "invalid_callback" }), { status: 400, headers: { "Content-Type": "application/json" } }));
}

/** Types a redirect address into the card's paste-back field and submits it through the card's own form. */
function useRejectedPaste(enabled: boolean) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!enabled) return;
    let attempts = 0;
    let timer = 0;
    let done = false;
    const run = () => {
      // The menu is a body-level popover, so the card is found in the document (a pinned capture renders only its own stage).
      const input = document.querySelector<HTMLInputElement>('section[aria-label="Account sign-in"] input[type="text"]');
      if (input && !done) {
        done = true;
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
        setter.call(input, "http://localhost:3000/?code=expired-code&state=stale");
        input.dispatchEvent(new Event("input", { bubbles: true }));
        timer = window.setTimeout(() => input.form?.requestSubmit(), 50);
        return;
      }
      if (!done && attempts++ < 80) timer = window.setTimeout(run, 50);
    };
    run();
    return () => window.clearTimeout(timer);
  }, [enabled]);
  return ref;
}

export function AccountSignInStage({ theme, solo, scenario, rejected = false }: { theme: StageTheme; solo: string; scenario: AccountScenario; rejected?: boolean }) {
  answerAccountDaemon(scenario);
  const ref = useRejectedPaste(rejected);
  return <OnboardingStage theme={theme} solo={solo}>
    <ProductProviders>
      <div ref={ref} className="flex h-full w-full flex-col">
        {/* The titlebar's right end, where the account tray sits. */}
        <div className="flex h-10 shrink-0 items-center justify-end border-b border-[var(--ct-border)] bg-[var(--ct-chrome-bg,var(--ct-surface))] px-3" data-testid="onboarding-titlebar">
          <PinnedMenu trigger='button[aria-haspopup="menu"]'>
            <div className="flex justify-end"><AccountTray onOpenPlans={() => undefined} /></div>
          </PinnedMenu>
        </div>
        <div className="flex-1" />
      </div>
    </ProductProviders>
  </OnboardingStage>;
}
