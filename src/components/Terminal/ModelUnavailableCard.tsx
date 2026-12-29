import type { Tab } from "../../lib/types";
import { isReadOnlyTab } from "../../lib/tabInputPolicy";
import { ProviderUpdateBubble } from "./ProviderUpdateBubble";
import { TabStatusLineModelPicker } from "./StatusLineModelPicker";
import { RecoveryNotice } from "./recovery/RecoveryNotice";
import { t } from "../../i18n";

export function ModelUnavailableCard({ tab, model, detail }: {
  tab?: Tab;
  model?: string;
  detail?: string | null;
}) {
  const choose = tab && !isReadOnlyTab(tab);
  return <RecoveryNotice needsAttention cause="model" severity="yellow" testId="model-unavailable-notice"
    title={model ? t("{model} is unavailable for this account", { model }) : t("This model is unavailable for this account")}
    detail="Choose another model to continue." details={detail}
    body={choose ? <div className="flex flex-wrap items-center gap-2">
      <TabStatusLineModelPicker tab={tab} label={model ?? t("Model")} triggerLabel="Choose another model" unavailableModel={model} />
      {tab.agent_type && <ProviderUpdateBubble providerId={tab.agent_type} callerTabId={tab.id} />}
    </div> : undefined} />;
}
