import { useContext, useSyncExternalStore } from "react";
import { MuxStateStoreContext } from "../../../store/multiplexer/context";
import { t } from "../../../i18n";

const noSubscribe = () => () => {};

export function CronReportTarget({ tabId, peerId }: { tabId: string; peerId?: string }) {
  const store = useContext(MuxStateStoreContext);
  const ref = peerId && !tabId.startsWith("mesh:") ? `mesh:${peerId}/${tabId}` : tabId;
  const name = useSyncExternalStore(store?.subscribe ?? noSubscribe,
    () => store?.getState().tabs[ref]?.title, () => undefined);
  if (!name) return <span>{t("Tab {id}", { id: tabId })}</span>;
  return <button type="button" className="ct-job-change" title={ref}
    onClick={() => window.dispatchEvent(new CustomEvent("codeterm:focus-tab", { detail: { tabId: ref } }))}>{name}</button>;
}
