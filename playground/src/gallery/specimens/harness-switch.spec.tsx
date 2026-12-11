import { useMemo } from "react";
import { ProviderSwitchDialog } from "../../../../src/components/Sidebar/ProviderSwitchDialog";
import { CLAUDE, ProductProviders, agentTab } from "../fixtures";
import { defineSpecimen } from "../types";

const noop = () => undefined;

function HarnessSwitchSpecimen({ provider = CLAUDE.id }: { provider?: string }) {
  const tab = useMemo(() => agentTab("switch-tab", { title: "Domios", agent_type: CLAUDE.id, agent_session_model: "opus" }), []);
  return <div className="gallery-fill" style={{ height: 560 }}>
    <ProductProviders tabs={[tab]}>
      <ProviderSwitchDialog tab={tab} initialProviderId={provider} onClose={noop} />
    </ProductProviders>
  </div>;
}

export default defineSpecimen<{ provider?: string }>({
  id: "harness-switch",
  title: "Switch harness",
  category: "Menus",
  stage: "wide",
  where: "src/components/Sidebar/ProviderSwitchDialog.tsx",
  notes: "Harness, model and effort in one panel: the chosen harness opens its models and effort in place, so nothing reopens.",
  Component: HarnessSwitchSpecimen,
  states: [
    { id: "same", label: "Current harness · change the model", props: {} },
    { id: "other", label: "Another harness chosen", props: { provider: "codex" } },
  ],
});
