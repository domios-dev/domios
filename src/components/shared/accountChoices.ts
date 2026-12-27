import type { ProviderAccountRow, ProviderAccountsSnapshot } from "../../hooks/providerAccountsTypes";
import { getLocale, t, tp } from "../../i18n";

export function accountChoiceName(account: ProviderAccountRow, providerName: string): string {
  return account.name ?? account.identity ?? providerName;
}

export function accountIdentity(account: ProviderAccountRow, providerName: string): string {
  return account.identity ?? accountChoiceName(account, providerName);
}

export function accountChoiceDescription(account: ProviderAccountRow): string | undefined {
  if (account.status === "signedOut") return t("Signed out");
  if (account.status === "checking") return t("Checking sign-in");
  if (account.status === "probeFailed") return t("Couldn't check sign-in");
  if (account.status === "signingIn") return t("Waiting for sign-in");
  if (account.status === "exhausted") {
    return account.resetsAtMs == null
      ? t("Limit reached")
      : t("Limit reached, resets {time}", {
        time: new Date(account.resetsAtMs).toLocaleTimeString(getLocale() === "ru" ? "ru-RU" : undefined, { hour: "2-digit", minute: "2-digit" }),
      });
  }
  if (account.status === "ready") return account.tabsInUse > 0
    ? tp("In use by {count} tab", "In use by {count} tabs", account.tabsInUse) : account.plan;
  return undefined;
}

export function accountChoices(snapshot: ProviderAccountsSnapshot) {
  return snapshot.accounts.filter(account => account.status !== "removing");
}

export function tabAccountIndicator(snapshot: ProviderAccountsSnapshot | null, accountId: string) {
  const choices = snapshot ? accountChoices(snapshot) : [];
  if (choices.length < 2 || choices[0].id === accountId) return null;
  return snapshot?.accounts.find(account => account.id === accountId) ?? null;
}
