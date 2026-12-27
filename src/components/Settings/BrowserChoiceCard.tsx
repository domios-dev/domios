import { useEffect, useRef, useState } from "react";
import { Globe } from "lucide-react";
import {
  browserLabel,
  cancelBrowserInstall,
  chooseBrowser,
  onBrowserInstall,
  readBrowserRuntime,
  recheckBrowserRuntime,
  startBrowserInstall,
  type BrowserChoice,
  type BrowserInstallPhase,
  type BrowserRuntimeState,
} from "../../lib/browserRuntime";
import { Button } from "../shared/Button";
import { BusyState } from "../shared/BusyState";
import { SettingsCard } from "./shared";
import { t } from "../../i18n";

/**
 * Which browser the Browser surface runs on: Automatic (this computer's Chrome or Edge, else Domios's own copy),
 * a system browser, Domios's private browser, or a path the person picks. Rows in the menu-row rhythm with the
 * found version beside each, so the choice is concrete.
 */
export function BrowserChoiceCard({ peerId }: { peerId?: string | null }) {
  const [state, setState] = useState<BrowserRuntimeState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [path, setPath] = useState("");
  const [busy, setBusy] = useState(false);

  const [installing, setInstalling] = useState(false);
  const [unsupported, setUnsupported] = useState(false);
  const operation = useRef<string | null>(null);
  const seen = useRef(new Map<string, BrowserInstallPhase>());

  useEffect(() => {
    let stop: (() => void) | null = null;
    let live = true;
    const settle = (phase: BrowserInstallPhase, reason?: string | null) => {
      if (phase === "completed") { operation.current = null; setInstalling(false); void readBrowserRuntime(peerId).then((next) => { if (isRuntimeState(next)) setState(next); }).catch(() => undefined); }
      else if (phase === "failed") { operation.current = null; setInstalling(false); setError(reason?.trim() || t("The browser could not be installed.")); }
    };
    void onBrowserInstall((event) => {
      seen.current.set(event.operation_id, event.phase);
      if (event.operation_id === operation.current) settle(event.phase, event.error);
    }, peerId).then((unlisten) => { if (live) stop = unlisten; else unlisten(); });
    settleRef.current = settle;
    return () => { live = false; stop?.(); };
  }, [peerId]);
  const settleRef = useRef<(phase: BrowserInstallPhase, reason?: string | null) => void>(() => undefined);

  const install = () => {
    if (operation.current) return;
    setInstalling(true); setError(null);
    void startBrowserInstall(peerId).then((started) => {
      operation.current = started.operation_id;
      const early = seen.current.get(started.operation_id);
      if (early) settleRef.current(early);
    }).catch((failure) => { setInstalling(false); setError(failure instanceof Error ? failure.message : String(failure)); });
  };

  useEffect(() => {
    let live = true;
    // A daemon without the browser runtime routes (an older machine) answers nothing usable: the section hides.
    readBrowserRuntime(peerId).then((next) => {
      if (!live) return;
      if (!isRuntimeState(next)) { setUnsupported(true); return; }
      setState(next); setPath(next.custom_path ?? "");
      if (next.operation_id && next.phase !== "completed" && next.phase !== "failed") { operation.current = next.operation_id; setInstalling(true); }
    }).catch(() => { if (live) setUnsupported(true); });
    return () => { live = false; };
  }, [peerId]);

  const choose = (choice: BrowserChoice, customPath?: string) => {
    setBusy(true); setError(null);
    void chooseBrowser(choice, customPath, peerId).then((next) => { if (isRuntimeState(next)) setState(next); })
      .catch((failure) => setError(failure instanceof Error ? failure.message : String(failure)))
      .finally(() => setBusy(false));
  };

  // The daemon installs only for the choice that needs it: the Domios browser selected, or Automatic / System with
  // no browser found (System then switches to the Domios browser). With a detected Edge or Chrome nothing is
  // missing, so there is no install offer.
  const canInstall = Boolean(state && !state.bundled.installed && state.bundled.install_supported
    && (state.choice === "bundled" || ((state.choice === "auto" || state.choice === "system") && state.status === "needs_browser")));
  const [checking, setChecking] = useState(false);
  const recheck = () => {
    setChecking(true); setError(null);
    void recheckBrowserRuntime(peerId).then((next) => { if (isRuntimeState(next)) setState(next); })
      .catch((failure) => setError(failure instanceof Error ? failure.message : String(failure)))
      .finally(() => setChecking(false));
  };
  const system = state?.detected.find((entry) => entry.kind !== "chrome_for_testing" && entry.kind !== "custom") ?? null;
  const options: Array<{ choice: BrowserChoice; title: string; hint: string; disabled?: boolean }> = state ? [
    { choice: "auto", title: t("Automatic"), hint: system ? t("Uses {browser}", { browser: browserLabel(system) }) : state.bundled.installed ? t("Uses the Domios browser") : t("Installs the Domios browser when needed") },
    { choice: "system", title: t("This computer's browser"), hint: system ? `${browserLabel(system)} · ${system.path}` : t("Chrome, Edge or Chromium not found"), disabled: !system },
    { choice: "bundled", title: t("Domios browser"), hint: state.bundled.installed ? t("Private copy · {version}", { version: state.bundled.version ?? t("installed") }) : t("A private copy just for Domios, not installed yet") },
    { choice: "custom", title: t("Choose a path"), hint: state.custom_path ?? t("Any Chromium-based browser") },
  ] : [];

  if (unsupported) return null;
  return <SettingsCard icon={<Globe size={16} />} title={t("Browser")}
    description={t("The browser your agents use in the Browser. Automatic picks this computer's Chrome or Edge, or Domios's own private copy.")}>
    {error && <p role="alert" className="m-0 text-[12px] text-[var(--ct-red)]">{error}</p>}
    {!state && !error && <p className="m-0 text-[12px] text-[var(--ct-muted-fg)]">Checking this computer…</p>}
    {state && <div role="radiogroup" aria-label="Browser" className="flex flex-col gap-0.5">
      {options.map((option) => {
        const selected = state.choice === option.choice;
        return <div key={option.choice} className={`rounded-[9px] ${selected ? "bg-[color-mix(in_srgb,var(--ct-fg)_5%,transparent)]" : ""}`}>
          <div className="flex items-center gap-2 pr-2.5">
          <button type="button" role="radio" aria-checked={selected} disabled={busy || option.disabled}
            onClick={() => { if (option.choice !== "custom") choose(option.choice); else if (path.trim()) choose("custom", path.trim()); }}
            className="flex min-w-0 flex-1 items-center gap-3 rounded-[9px] px-2.5 py-2 text-left hover:bg-[var(--ct-hover)] disabled:cursor-default disabled:opacity-50">
            <span aria-hidden="true" className={`h-3.5 w-3.5 shrink-0 rounded-full border ${selected ? "border-[4px] border-[var(--ct-accent)]" : "border-[var(--ct-border)]"}`} />
            <span className="flex min-w-0 flex-col">
              <span className="text-[13px] font-medium text-[var(--ct-fg)]">{option.title}</span>
              <span className="truncate text-[11.5px] text-[var(--ct-muted-fg)]" title={option.hint}>{option.hint}</span>
            </span>
          </button>
          {option.choice === "bundled" && canInstall && (installing
            ? <span className="flex shrink-0 items-center gap-2">
                <BusyState inline label={t("Installing…")} className="text-[12px] text-[var(--ct-muted-fg)]" />
                <Button variant="ghost" size="compact" onClick={() => { void cancelBrowserInstall(peerId).catch(() => undefined); }}>Cancel</Button>
              </span>
            : <Button variant="outline" size="compact" className="shrink-0" onClick={install}>Install</Button>)}
          </div>
          {option.choice === "custom" && (selected || path) && <form className="flex items-center gap-2 px-2.5 pb-2.5 pl-[2.6rem]"
            onSubmit={(event) => { event.preventDefault(); if (path.trim()) choose("custom", path.trim()); }}>
            <input aria-label="Browser path" value={path} onChange={(event) => setPath(event.target.value)} spellCheck={false}
              placeholder="C:\\Program Files\\…\\chrome.exe" className="ct-input ct-input--compact ct-input--mono min-w-0 flex-1" />
            <Button type="submit" variant="outline" size="compact" disabled={busy || !path.trim()}>Use</Button>
          </form>}
        </div>;
      })}
      <div className="flex justify-end pt-1">
        <Button variant="ghost" size="compact" data-testid="browser-runtime-recheck" loading={checking} disabled={busy || installing} onClick={recheck}>Check again</Button>
      </div>
    </div>}
  </SettingsCard>;
}

function isRuntimeState(value: unknown): value is BrowserRuntimeState {
  const state = value as Partial<BrowserRuntimeState> | null;
  return Boolean(state && typeof state.choice === "string" && Array.isArray(state.detected) && state.bundled && typeof state.bundled === "object");
}
