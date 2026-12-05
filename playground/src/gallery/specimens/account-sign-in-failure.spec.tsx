import { AccountSignInStage } from "../accountSignInStage";
import { defineSpecimen } from "../types";

export default defineSpecimen({
  id: "account-sign-in-failure",
  title: "Domios account sign-in · failed",
  category: "Onboarding",
  where: "src/components/Titlebar/AccountTray.tsx · src/components/Settings/accountModel.ts · useAccount.ts",
  stage: "full",
  notes: "The account menu after a Domios sign-in failed (the callback could not be validated): the failure message and Retry above the sign-in options. Daemon routes are answered for this specimen only.",
  Component: AccountSignInStage,
  states: [
    { id: "dark-failed", label: "Dark · failed + Retry", props: { theme: "dark", solo: "dark-failed", scenario: "failed" } },
    { id: "light-failed", label: "Light · failed + Retry", props: { theme: "light", solo: "light-failed", scenario: "failed" } },
  ],
});
