import { AccountSignInStage } from "../accountSignInStage";
import { defineSpecimen } from "../types";

export default defineSpecimen({
  id: "account-sign-in",
  title: "Domios account sign-in",
  category: "Onboarding",
  where: "src/components/Titlebar/AccountTray.tsx · AccountSignInCard.tsx · src/components/Settings/useAccount.ts",
  stage: "full",
  notes: "The account menu while a Domios sign-in is pending and the browser did not open: the sign-in link, Open this on this computer, Copy link and the paste-back field for a redirect address; the second pair submits an address the daemon rejects. Daemon routes are answered for this specimen only.",
  Component: AccountSignInStage,
  states: [
    { id: "dark-pending", label: "Dark · link + paste-back", props: { theme: "dark", solo: "dark-pending", scenario: "pending" } },
    { id: "light-pending", label: "Light · link + paste-back", props: { theme: "light", solo: "light-pending", scenario: "pending" } },
    { id: "dark-rejected", label: "Dark · pasted address rejected", props: { theme: "dark", solo: "dark-rejected", scenario: "pending", rejected: true } },
    { id: "light-rejected", label: "Light · pasted address rejected", props: { theme: "light", solo: "light-rejected", scenario: "pending", rejected: true } },
  ],
});
