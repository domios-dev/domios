import { useEffect, useRef, useState } from "react";
import { nativeBridge } from "../../lib/nativeBridge";
import {
  NODE_DOWNLOAD_URL,
  onAppRuntimeInstall,
  recheckAppRuntime,
  runtimeDisplayName,
  startAppRuntimeInstall,
  type AppRuntimeInstallEvent,
  type AppRuntimeInstallPhase,
} from "../../lib/appRuntimeInstall";
import type { AppBackendRuntimeInfo, AppRuntimeRequirement } from "../../lib/workspaceAppsTypes";
import { Button } from "../shared/Button";
import { BusyState } from "../shared/BusyState";
import { AppIcon } from "./appIcons";

/** What the card shows: asking, installing (with its step), failed, or starting the app once the runtime is in. */
export type AppRuntimeCardView =
  | { kind: "needed" }
  | { kind: "installing"; phase: Exclude<AppRuntimeInstallPhase, "completed" | "failed">; outputTabId?: string | null }
  | { kind: "failed"; reason: string; detail?: string | null }
  | { kind: "starting" };

const STEPS = [
  ["downloading", "Download"],
  ["installing", "Install"],
  ["verifying", "Check"],
] as const;

/**
 * The calm "needs Node.js" card inside an app's window: what is needed and why in one sentence, one button that
 * installs it, and the manual route beside it. It is the same family as the Welcome install and sign-in cards.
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
  const why = requirement.found_version
    ? `${appTitle} needs ${runtime} ${floor} or newer to run its engine. This computer has ${requirement.found_version}.`
    : `${appTitle} runs its engine on ${runtime} ${floor} or newer, which is not on this computer yet.`;
  const manual = <button type="button" className="text-[12.5px] text-[var(--ct-muted-fg)] underline-offset-2 hover:text-[var(--ct-fg)] hover:underline"
    onClick={() => { void nativeBridge.openUrl(NODE_DOWNLOAD_URL); }}>I&rsquo;ll install it myself</button>;

  return <section role="group" aria-label={`${appTitle} needs ${runtime}`} data-testid="app-runtime-card" data-view={view.kind}
    className="mx-auto flex w-full max-w-[26rem] flex-col items-center gap-4 rounded-2xl border border-[var(--ct-border)] bg-[color-mix(in_srgb,var(--ct-surface)_70%,transparent)] px-6 py-7 text-center">
    <span className="flex h-11 w-11 items-center justify-center rounded-xl border border-[var(--ct-border)] bg-[var(--ct-bg)] text-[var(--ct-fg)]" aria-hidden="true">
      <AppIcon icon={appIcon ?? null} size={20} />
    </span>

    {view.kind === "starting" ? <>
      <h3 className="m-0 text-[15px] font-semibold text-[var(--ct-fg)]">{runtime} is ready</h3>
      <BusyState inline label={`Starting ${appTitle}…`} className="text-[13px] text-[var(--ct-muted-fg)]" />
    </> : <>
      <div className="flex flex-col gap-1.5">
        <h3 className={`m-0 text-[15px] font-semibold ${view.kind === "failed" ? "text-[var(--ct-red)]" : "text-[var(--ct-fg)]"}`}>
          {view.kind === "failed" ? `${runtime} could not be installed` : `${appTitle} needs ${runtime}`}
        </h3>
        <p className="m-0 text-[13px] leading-relaxed text-[var(--ct-muted-fg)] [text-wrap:pretty]">{view.kind === "failed" ? view.reason : why}</p>
      </div>

      {view.kind === "installing" && <div className="flex flex-col items-center gap-2.5">
        <ol aria-label="Install steps" className="m-0 flex list-none gap-4 p-0 text-[13px]">
          {STEPS.map(([step, label]) => <li key={step} aria-current={view.phase === step ? "step" : undefined}
            className={view.phase === step ? "font-semibold text-[var(--ct-fg)]" : "text-[var(--ct-muted-fg)]"}>{label}</li>)}
        </ol>
        <BusyState inline label={`Installing ${runtime}…`} className="text-[12.5px] text-[var(--ct-muted-fg)]" />
        {view.outputTabId && onShowOutput && <button type="button" className="text-[12px] text-[var(--ct-muted-fg)] underline-offset-2 hover:text-[var(--ct-fg)] hover:underline"
          onClick={() => onShowOutput(view.outputTabId!)}>Show output</button>}
      </div>}

      {view.kind === "needed" && <div className="flex flex-col items-center gap-2.5">
        {requirement.install_supported
          ? <Button variant="primary" data-testid="app-runtime-install" onClick={onInstall}>Install {runtime}</Button>
          : <Button variant="primary" data-testid="app-runtime-download" onClick={() => { void nativeBridge.openUrl(NODE_DOWNLOAD_URL); }}>Get {runtime}</Button>}
        <div className="flex items-center gap-3">
          {requirement.install_supported && manual}
          <button type="button" data-testid="app-runtime-recheck" className="text-[12.5px] text-[var(--ct-muted-fg)] underline-offset-2 hover:text-[var(--ct-fg)] hover:underline"
            onClick={onRecheck}>Check again</button>
        </div>
      </div>}

      {view.kind === "failed" && <div className="flex w-full flex-col items-center gap-2.5">
        <div className="flex items-center gap-3">
          {requirement.install_supported && <Button variant="primary" data-testid="app-runtime-retry" onClick={onInstall}>Retry</Button>}
          {manual}
        </div>
        {view.detail && <details className="w-full text-left text-[12px] text-[var(--ct-muted-fg)]">
          <summary className="cursor-pointer select-none text-center">Details</summary>
          <pre className="mt-1.5 max-h-40 overflow-auto whitespace-pre-wrap rounded-lg bg-[var(--ct-bg)] p-2.5 font-mono text-[11px] [overflow-wrap:anywhere]">{view.detail}</pre>
        </details>}
      </div>}
    </>}
  </section>;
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
