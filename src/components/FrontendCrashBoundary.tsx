import { PaneState } from "./shared/PaneState";
import { Button } from "./shared/Button";
import { Minus, Square, X } from "lucide-react";
import { Component, type ErrorInfo, type ReactNode } from "react";
import { releaseBootCover } from "../lib/bootCover";
import { nativeBridge } from "../lib/nativeBridge";
import { clearStateSnapshot } from "../lib/stateCache";
import { clearRelayTarget } from "../lib/webApi";
import { t, msg } from "../i18n";
import { recordRenderCrash } from "../lib/renderCrashJournal";
import { ChatStateJournalScope } from "../lib/chatStateJournal";

export const SAFE_START_KEY = "codeterm:crash-safe-start";

/** Same document, relay reset to this machine — a hash-only diff so `replace` + `reload` is one deterministic load. */
function safeStartUrl(location: { origin: string; pathname: string; search: string }): string {
  return `${location.origin}${location.pathname}${location.search}#relay=self`;
}

function armSafeStart(): void {
  try {
    window.sessionStorage.setItem(SAFE_START_KEY, "1");
  } catch {
  }
}

function consumeSafeStart(): boolean {
  try {
    if (!window.sessionStorage.getItem(SAFE_START_KEY)) return false;
    window.sessionStorage.removeItem(SAFE_START_KEY);
    return true;
  } catch {
    return false;
  }
}

function hardNavigate(url: string): void {
  window.location.replace(url);
  window.location.reload();
}

type Props = {
  children: ReactNode;
  scope?: "chat";
  tabId?: string;
  /** Injected by tests; production performs a real document navigation. */
  navigate?: (url: string) => void;
};
type State = { error: Error | null; safeStart: boolean; componentStack?: string };

const FALLBACK_ERROR_MESSAGE = msg("The interface failed without an error message.");
const FALLBACK_STACK = "No stack trace was available.";

function crashDetails(error: Error): { message: string; stack: string } {
  const rawMessage = error.message.trim();
  const message = rawMessage || t(FALLBACK_ERROR_MESSAGE);
  const stack = error.stack?.trimEnd() ?? "";
  if (!stack.trim()) return { message, stack: FALLBACK_STACK };

  const lines = stack.split(/\r?\n/);
  const firstLine = lines[0]?.trim() ?? "";
  if (rawMessage && !firstLine.startsWith("at ") && !firstLine.startsWith("at\t") && firstLine.endsWith(rawMessage)) {
    lines.shift();
  }

  const remainingStack = lines.join("\n").trimEnd();
  return { message, stack: remainingStack.trim() ? remainingStack : FALLBACK_STACK };
}

function CrashWindowChrome() {
  const appWindow = nativeBridge.window;
  return (
    <header className="frontend-crash__chrome" data-tauri-drag-region>
      <span data-tauri-drag-region>Domios</span>
      {appWindow && (
        <nav aria-label="Window controls">
          <button type="button" aria-label="Minimize" onClick={() => void appWindow.minimize()}><Minus size={14} aria-hidden="true" /></button>
          <button type="button" aria-label="Maximize" onClick={() => void appWindow.toggleMaximize()}><Square size={12} aria-hidden="true" /></button>
          <button type="button" aria-label="Close" onClick={() => void appWindow.close()}><X size={14} aria-hidden="true" /></button>
        </nav>
      )}
    </header>
  );
}

export class FrontendCrashBoundary extends Component<Props, State> {
  private reportedCrash = false;
  state: State = { error: null, safeStart: this.props.scope !== "chat" && consumeSafeStart() };

  static getDerivedStateFromError(error: Error): Pick<State, "error"> {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    if (!this.reportedCrash) {
      this.reportedCrash = true;
      recordRenderCrash(this.props.scope ?? "root", this.props.tabId, error, info.componentStack ?? "");
    }
    // React's own stack names only its internals; the component stack names the component that failed.
    if (info.componentStack) this.setState({ componentStack: info.componentStack.trim() });
    releaseBootCover();
  }

  // The snapshot cache is keyed by relay target, so it must be dropped before the target is.
  private leaveCrashedLocation = (): void => {
    clearStateSnapshot();
    clearRelayTarget();
    armSafeStart();
    (this.props.navigate ?? hardNavigate)(safeStartUrl(window.location));
  };

  private openAfterSafeStart = (): void => {
    this.setState({ error: null, safeStart: false });
  };

  render(): ReactNode {
    if (this.state.safeStart) {
      return (
        <div className="frontend-crash__shell">
          <CrashWindowChrome />
          <main className="frontend-crash" role="status" aria-labelledby="frontend-safe-start-title">
            <section className="frontend-crash__note">
              <h1 id="frontend-safe-start-title">Left the location that crashed</h1>
              <p>Domios opens on this machine with a fresh layout instead of returning to the view that failed.</p>
              <Button variant="primary" onClick={this.openAfterSafeStart}>Open Domios</Button>
            </section>
          </main>
        </div>
      );
    }

    if (!this.state.error) return <ChatStateJournalScope.Provider value={this.props.scope === "chat" ? this.props.tabId : undefined}>{this.props.children}</ChatStateJournalScope.Provider>;

    if (this.props.scope === "chat") return <section role="alert" className="h-full">
      <PaneState error={{ code: "chat_crash", raw: this.state.error.message }}
        actions={[{ label: t("Reload chat"), onClick: () => { this.reportedCrash = false; this.setState({ error: null, componentStack: undefined }); } }]} />
    </section>;

    const details = crashDetails(this.state.error);

    return (
      <div className="frontend-crash__shell">
        <CrashWindowChrome />
        <main className="frontend-crash" aria-label="The interface could not render">
          <PaneState error={{ code: "frontend_crash", raw: [details.message, this.state.componentStack && `Components:\n${this.state.componentStack}`, details.stack].filter(Boolean).join("\n") }} actions={[
            { label: t("Reload interface"), onClick: () => window.location.reload() },
            { label: t("Leave this location"), onClick: this.leaveCrashedLocation },
          ]} />
        </main>
      </div>
    );
  }
}
