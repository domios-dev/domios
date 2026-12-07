import { Component as ReactComponent, lazy, memo, Suspense, useState, type ComponentType, type ReactNode } from "react";
import { Loader } from "./Loader";
import { PaneState } from "./PaneState";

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
class LoadFailure extends ReactComponent<{ onRetry: () => void; children: ReactNode }, { error: unknown }> {
  state: { error: unknown } = { error: null };
  static getDerivedStateFromError(error: unknown) { return { error: error ?? new Error("The panel failed to load") }; }
  render() {
    if (!this.state.error) return this.props.children;
    const raw = this.state.error instanceof Error ? this.state.error.message : String(this.state.error);
    return <div data-testid="deferred-load-failed" className="h-full min-h-48">
      <PaneState error={{ code: "panel_load_failed", raw }} actions={[
        { label: "Reload interface", onClick: () => window.location.reload() },
        { label: "Try again", onClick: () => { this.setState({ error: null }); this.props.onRetry(); } },
      ]} />
    </div>;
  }
}

/** `fallback` stands in while the code loads; a panel passes a skeleton of itself so the swap moves nothing. */
export function deferredComponent<Props extends object>(load: () => Promise<{ default: ComponentType<Props> }>, fallback: ReactNode = <Loader label="Loading" />) {
  let Loaded = lazy(() => loadWithRetry(load));
  // Panels stay mounted while hidden; an unchanged prop set must not re-render them with the app shell.
  return memo(function DeferredComponent(props: Props) {
    const [, retried] = useState(0);
    const retry = () => {
      // A failed lazy() keeps its error, so Retry starts a fresh load.
      Loaded = lazy(() => loadWithRetry(load));
      retried((n) => n + 1);
    };
    return <LoadFailure onRetry={retry}>
      <Suspense fallback={fallback}>
        <Loaded {...props} />
      </Suspense>
    </LoadFailure>;
  });
}
