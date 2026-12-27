import { tabActivity } from "../../lib/tabActivity";
import type { ProviderDescriptor, Tab, TabStatus } from "../../lib/types";
import { t } from "../../i18n";

export interface TabProviderMenuView {
  providers: ProviderDescriptor[];
  currentProviderId: string;
  blockedReason: string | null;
}

export function supportsProviderHandoff(provider: ProviderDescriptor): boolean {
  return provider.transport === "pty" || provider.agent_runtime != null;
}

export function tabProviderMenuView(tab: Tab, descriptors: ProviderDescriptor[], status: TabStatus | null | undefined): TabProviderMenuView | null {
  const current = tab.agent_type;
  if (!current) return null;
  const providers = descriptors.filter(supportsProviderHandoff);
  const own = providers.find((provider) => provider.id === current);
  // Worth offering when there is another harness to continue on, or another model on this one.
  if (!own || (providers.length < 2 && own.available_models.length < 2)) return null;
  return { providers, currentProviderId: current, blockedReason: tabActivity(tab, status).active ? "Wait for idle or stop the current turn before switching." : null };
}

/** One entry for model and harness: the same harness changes the model in place, another continues through a handoff. */
export function tabProviderEntryLabel(_view: TabProviderMenuView): string {
  return t("Switch harness…");
}

export interface ProviderSwitchOptions { model?: string; reasoningEffort?: string; launchProfile?: string; resumeSessionId?: string; expectLatest?: boolean; expectedSource?: { provider: string; session_id: string | null; nonce: string | null }; force?: boolean }
export type ProviderSwitchResult = import("../../../gen/ProviderSwitchOutcome").ProviderSwitchOutcome;

export type ProviderSwitchStatus = import("../../../gen/ProviderSwitchStatus").ProviderSwitchStatus;

export interface TabProviderSwitchApi {
  switchProvider(tabId: string, providerId: string, options?: ProviderSwitchOptions): Promise<ProviderSwitchStatus | ProviderSwitchResult | void>;
}

export async function switchTabProvider(api: TabProviderSwitchApi, tabId: string, providerId: string, options?: ProviderSwitchOptions): Promise<ProviderSwitchStatus | ProviderSwitchResult | void> {
  return api.switchProvider(tabId, providerId, options);
}
