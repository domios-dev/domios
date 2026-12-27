import { useEffect, useRef, useState } from "react";
import { Globe } from "lucide-react";
import { nativeBridge } from "../../lib/nativeBridge";
import {
  CHROME_DOWNLOAD_URL,
  cancelBrowserInstall,
  chooseBrowser,
  onBrowserInstall,
  readBrowserRuntime,
  recheckBrowserRuntime,
  startBrowserInstall,
  type BrowserRuntimeInstallEvent,
  type NeedsBrowser,
} from "../../lib/browserRuntime";
import { RuntimeInstallCard, type RuntimeInstallView } from "../shared/RuntimeInstallCard";
import { t } from "../../i18n";

const QUIET = "text-[12.5px] text-[var(--ct-muted-fg)] underline-offset-2 hover:text-[var(--ct-fg)] hover:underline";

/**
 * The Browser surface's "no browser yet" card: the same family as the studios' Node.js card. A missing browser
 * offers Domios's own private copy (Chrome for Testing) in one click, or the person's own Chrome; a custom path
 * that vanished offers going back to Automatic.
 */
export function BrowserNeededCard({ needs, view, onInstall, onRecheck, onUseAutomatic, onCancel, onShowOutput }: {
  needs: NeedsBrowser;
  view: RuntimeInstallView;
  onInstall: () => void;
  onRecheck: () => void;
  onUseAutomatic?: () => void;
  onCancel?: () => void;
  onShowOutput?: (tabId: string) => void;
}) {
  const custom = needs.reason === "custom_path_missing";
  const getChrome = () => { void nativeBridge.openUrl(CHROME_DOWNLOAD_URL); };
  // A vanished custom path is fixed by choosing again, so going back to Automatic is the main action there.
  const automaticFirst = custom && Boolean(onUseAutomatic);
  return <RuntimeInstallCard
    testId="browser-runtime-card"
    icon={<Globe size={20} aria-hidden="true" />}
    label={t("The Browser needs a browser")}
    title={custom ? t("Your chosen browser is missing") : t("No browser on this computer yet")}
    why={custom
      ? t("Settings point to {path}, which is not there any more.", { path: needs.customPath ?? t("a browser") })
      : t("The Browser runs on Chrome, Edge or Chromium, and none is installed. Domios can add a private copy just for itself.")}
    thing={t("the browser")}
    installSupported={needs.installSupported && !automaticFirst}
    installLabel={t("Install browser")}
    manualLabel={automaticFirst ? t("Use Automatic") : t("Get Google Chrome")}
    onManual={automaticFirst ? onUseAutomatic! : getChrome}
    readyTitle={t("Browser installed")}
    startingLabel={t("Opening the page…")}
    view={view}
    onInstall={onInstall}
    onRecheck={onRecheck}
    onCancel={onCancel}
    onShowOutput={onShowOutput}
    extra={automaticFirst ? <button type="button" className={QUIET} onClick={getChrome}>Get Google Chrome</button> : undefined}
  />;
}

/**
 * Drives the card: starts the install, follows its events (kept per operation, so one that lands before the POST
 * answers is not lost), and shows "starting" until the surface stops reporting needsBrowser.
 */
export function useBrowserInstall(needs: NeedsBrowser | null | undefined, peerId?: string | null): {
  view: RuntimeInstallView | null;
  needs: NeedsBrowser | null;
  install: () => void;
  recheck: () => void;
  useAutomatic: () => void;
  cancel: () => void;
} {
  const [view, setView] = useState<RuntimeInstallView>({ kind: "needed" });
  const operation = useRef<string | null>(null);
  const seen = useRef(new Map<string, BrowserRuntimeInstallEvent>());

  const apply = (event: BrowserRuntimeInstallEvent) => {
    if (event.phase === "completed") { operation.current = null; setView({ kind: "starting" }); }
    else if (event.phase === "failed") { operation.current = null; setView({ kind: "failed", reason: event.error?.trim() || t("The installer stopped before it finished."), detail: event.detail }); }
    else setView({ kind: "installing", phase: event.phase, outputTabId: event.tab_id });
  };

  useEffect(() => {
    let stop: (() => void) | null = null;
    let live = true;
    void onBrowserInstall((event) => {
      seen.current.set(event.operation_id, event);
      if (event.operation_id === operation.current) apply(event);
    }, peerId).then((unlisten) => { if (live) stop = unlisten; else unlisten(); });
    return () => { live = false; stop?.(); };
  }, [peerId]);

  // A late viewer picks up an install that is already running.
  const asking = Boolean(needs);
  useEffect(() => {
    if (!asking || operation.current) return;
    let live = true;
    void readBrowserRuntime(peerId).then((state) => {
      if (!live || operation.current) return;
      // A failure this view missed still offers Retry.
      if (!state?.operation_id && state?.failure) { setView({ kind: "failed", reason: state.failure.message }); return; }
      if (!state?.operation_id) return;
      operation.current = state.operation_id;
      const early = seen.current.get(state.operation_id);
      if (early) apply(early);
      else if (state.phase && state.phase !== "completed" && state.phase !== "failed") setView({ kind: "installing", phase: state.phase });
    }).catch(() => undefined);
    return () => { live = false; };
  }, [asking, peerId]);

  // The surface stopped asking (the page came up after an install, a recheck or another choice): whatever the card
  // showed, even a failure, is over. Reset so a later missing browser starts fresh.
  useEffect(() => {
    if (needs) return;
    operation.current = null;
    setView({ kind: "needed" });
  }, [needs]);

  const install = () => {
    if (operation.current) return;
    setView({ kind: "installing", phase: "downloading" });
    void startBrowserInstall(peerId)
      .then((started) => {
        operation.current = started.operation_id;
        const early = seen.current.get(started.operation_id);
        if (early) apply(early);
        else setView({ kind: "installing", phase: "downloading", outputTabId: started.tab_id });
      })
      .catch((failure) => setView({ kind: "failed", reason: failure instanceof Error ? failure.message : String(failure) }));
  };
  const recheck = () => { void recheckBrowserRuntime(peerId).catch(() => undefined); };
  const useAutomatic = () => { void chooseBrowser("auto", null, peerId).catch(() => undefined); };
  const cancel = () => { void cancelBrowserInstall(peerId).catch(() => undefined); };

  // The card follows the live surface state only: no needsBrowser, no card.
  if (!needs) return { view: null, needs: null, install, recheck, useAutomatic, cancel };
  return { view, needs, install, recheck, useAutomatic, cancel };
}
