import { useEffect, useRef, useState } from "react";
import { nativeBridge } from "../../lib/nativeBridge";
import {
  NODE_DOWNLOAD_URL,
  onAppRuntimeInstall,
  recheckAppRuntime,
  runtimeDisplayName,
  startAppRuntimeInstall,
  type AppRuntimeInstallEvent,
} from "../../lib/appRuntimeInstall";
import type { AppBackendRuntimeInfo, AppRuntimeRequirement } from "../../lib/workspaceAppsTypes";
import { RuntimeInstallCard, type RuntimeInstallView } from "../shared/RuntimeInstallCard";
import { AppIcon } from "./appIcons";
import { t } from "../../i18n";

/** What the card shows: asking, installing (with its step), failed, or starting the app once the runtime is in. */
export type AppRuntimeCardView = RuntimeInstallView;

/**
 * The calm "needs Node.js" card inside an app's window: what is needed and why in one sentence, one button that
 * installs it, and the manual route beside it. The shared RuntimeInstallCard keeps it in one family with the
 * Browser's card and the Welcome install cards.
 */
export function AppRuntimeNeededCard({ appTitle, appIcon, requirement, view, onInstall, onRecheck, onShowOutput }: {
  appTitle: string;
  appIcon?: string | null;
  requirement: AppRuntimeRequirement;
  view: AppRuntimeCardView;
  onInstall: () => void;
  onRecheck: () => void;
  onShowOutput?: (tabId: string) => void;
}) {
  const runtime = runtimeDisplayName(requirement.runtime);
  const floor = requirement.min_version;
  return <RuntimeInstallCard
    testId="app-runtime-card"
    icon={<AppIcon icon={appIcon ?? null} size={20} />}
    label={t("{appTitle} needs {runtime}", { appTitle, runtime })}
    title={t("{appTitle} needs {runtime}", { appTitle, runtime })}
    why={requirement.found_version
      ? `${appTitle} needs ${runtime} ${floor} or newer to run its engine. This computer has ${requirement.found_version}.`
      : `${appTitle} runs its engine on ${runtime} ${floor} or newer, which is not on this computer yet.`}
    thing={runtime}
    installSupported={requirement.install_supported}
    installLabel={`Install ${runtime}`}
    manualLabel={requirement.install_supported ? "I’ll install it myself" : `Get ${runtime}`}
    onManual={() => { void nativeBridge.openUrl(NODE_DOWNLOAD_URL); }}
    readyTitle={`${runtime} is ready`}
    startingLabel={`Starting ${appTitle}…`}
    view={view}
    onInstall={onInstall}
    onRecheck={onRecheck}
    onShowOutput={onShowOutput}
  />;
}

/** The runtime this app is waiting for, or null when its backend is not blocked on one. */
export function pendingRuntime(runtime: AppBackendRuntimeInfo | null | undefined): AppRuntimeRequirement | null {
  return runtime?.status === "needs_runtime" && runtime.requirement ? runtime.requirement : null;
}

/**
 * Drives the card from the daemon: starts the install, follows its events, and hands over to "starting" once the
 * runtime is in; the app's own backend status then takes the card away when it runs.
 */
export function useAppRuntimeInstall(appId: string, runtime: AppBackendRuntimeInfo | null | undefined, peerId?: string | null): {
  view: AppRuntimeCardView | null;
  requirement: AppRuntimeRequirement | null;
  install: () => void;
  recheck: () => void;
} {
  const requirement = pendingRuntime(runtime);
  const [view, setView] = useState<AppRuntimeCardView>({ kind: "needed" });
  const [installed, setInstalled] = useState(false);
  const operation = useRef<string | null>(null);
  // Events can arrive before the install POST answers (a fast install finishes at once): keep the latest per
  // operation so the answer can catch up with what already happened.
  const seen = useRef(new Map<string, AppRuntimeInstallEvent>());
  const lastRequirement = useRef<AppRuntimeRequirement | null>(null);
  if (requirement) lastRequirement.current = requirement;

  const apply = (event: AppRuntimeInstallEvent) => {
    if (event.phase === "completed") { operation.current = null; setInstalled(true); setView({ kind: "starting" }); }
    else if (event.phase === "failed") { operation.current = null; setView({ kind: "failed", reason: event.error?.trim() || "The installer stopped before it finished.", detail: event.detail }); }
    else setView({ kind: "installing", phase: event.phase, outputTabId: event.tab_id });
  };

  useEffect(() => {
    let stop: (() => void) | null = null;
    let live = true;
    void onAppRuntimeInstall((event) => {
      seen.current.set(event.operation_id, event);
      if (event.operation_id === operation.current) apply(event);
    }, peerId).then((unlisten) => { if (live) stop = unlisten; else unlisten(); });
    return () => { live = false; stop?.(); };
  }, [peerId]);

  const install = () => {
    if (!requirement || operation.current) return;
    setView({ kind: "installing", phase: "downloading" });
    void startAppRuntimeInstall(appId, requirement.runtime, peerId)
      .then((started) => {
        operation.current = started.operation_id;
        const early = seen.current.get(started.operation_id);
        if (early) apply(early);
        else setView({ kind: "installing", phase: "downloading", outputTabId: started.tab_id });
      })
      .catch((failure) => setView({ kind: "failed", reason: failure instanceof Error ? failure.message : String(failure) }));
  };
  const recheck = () => { void recheckAppRuntime(appId, peerId).catch(() => undefined); };

  // Once installed, the card stays as "starting" while the backend comes up; it leaves when the backend runs.
  if (runtime?.status === "running") return { view: null, requirement: null, install, recheck };
  if (!requirement && !(installed && runtime?.status === "starting")) return { view: null, requirement: null, install, recheck };
  return { view, requirement: requirement ?? lastRequirement.current, install, recheck };
}
