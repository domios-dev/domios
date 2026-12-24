import { Component as ReactComponent, lazy, memo, Suspense, type ComponentType, type ReactNode } from "react";
import { Loader } from "./Loader";
import { PaneState } from "./PaneState";
import { t } from "../../i18n";

/** One more try after this long: a dev server that is rewriting files, or a flaky network, usually answers by then. */
export const DEFERRED_RETRY_MS = 600;

const wait = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

async function loadWithRetry<Module>(load: () => Promise<Module>): Promise<Module> {
  try {
    return await load();
  } catch {
    await wait(DEFERRED_RETRY_MS);
    return load();
  }
}

/** A panel whose code failed to load says so in place, on the shared pane state with the Domios mark, instead of
 *  taking the whole interface down. */
class LoadFailure extends ReactComponent<{ children: ReactNode }, { error: unknown }> {
  state: { error: unknown } = { error: null };
  static getDerivedStateFromError(error: unknown) { return { error: error ?? new Error("The panel failed to load") }; }
  render() {
    if (!this.state.error) return this.props.children;
    const raw = this.state.error instanceof Error ? this.state.error.message : String(this.state.error);
    return <div data-testid="deferred-load-failed" className="h-full min-h-48">
      <PaneState error={{ code: "panel_load_failed", raw }} actions={[
        // No Try again: the browser keeps a failed module import for the life of the page, so only a reload helps.
        { label: t("Reload interface"), onClick: () => window.location.reload() },
      ]} />
    </div>;
  }
}

/** `fallback` stands in while the code loads; a panel passes a skeleton of itself so the swap moves nothing. */
export function deferredComponent<Props extends object>(load: () => Promise<{ default: ComponentType<Props> }>, fallback: ReactNode = <Loader label={t("Loading")} />) {
  const Loaded = lazy(() => loadWithRetry(load));
  // Panels stay mounted while hidden; an unchanged prop set must not re-render them with the app shell.
  return memo(function DeferredComponent(props: Props) {
    return <LoadFailure>
      <Suspense fallback={fallback}>
        <Loaded {...props} />
      </Suspense>
    </LoadFailure>;
  });
}
