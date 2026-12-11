// Counts which components actually rendered in each React commit, through the DevTools hook React reads at load.
// Install before react-dom is imported (vi.hoisted), then read per-component counts per scope.

const FUNCTION_COMPONENT = 0;
const CLASS_COMPONENT = 1;
const FORWARD_REF = 11;
const SIMPLE_MEMO_COMPONENT = 15;
const PERFORMED_WORK = 1;
const COMPOSITE_TAGS = new Set([FUNCTION_COMPONENT, CLASS_COMPONENT, FORWARD_REF, SIMPLE_MEMO_COMPONENT]);

export interface Fiber {
  tag: number;
  type: unknown;
  elementType: unknown;
  flags: number;
  memoizedProps: Record<string, unknown> | null;
  child: Fiber | null;
  sibling: Fiber | null;
  return: Fiber | null;
  alternate: Fiber | null;
}

/** Maps a rendered fiber to the scope its render is attributed to (for example the owning tab). */
export type FiberScope = (fiber: Fiber) => string;

export interface FiberCommitCounter {
  /** Renders per `scope::Component` since the last reset. */
  counts(): Map<string, number>;
  /** Renders that started at `scope::Component` itself rather than from its parent. */
  origins(): Map<string, number>;
  /** For renders passed down by the parent: which props changed identity, per `scope::Component`. */
  changedProps(): Map<string, Map<string, number>>;
  commits(): number;
  reset(): void;
}

export function fiberName(fiber: Fiber): string {
  const type = fiber.type as ((...args: never[]) => unknown) & { displayName?: string }
    | { displayName?: string; name?: string; render?: { displayName?: string; name?: string } } | null;
  if (!type) return "?";
  if (typeof type === "function") return type.displayName || type.name || "Anonymous";
  return type.displayName || type.render?.displayName || type.render?.name || "Anonymous";
}

function didRender(fiber: Fiber): boolean {
  return COMPOSITE_TAGS.has(fiber.tag) && (fiber.flags & PERFORMED_WORK) === PERFORMED_WORK;
}

export function installFiberCommitCounter(scopeOf: FiberScope): FiberCommitCounter {
  const counts = new Map<string, number>();
  let commits = 0;
  const origins = new Map<string, number>();
  const record = (fiber: Fiber) => {
    const key = `${scopeOf(fiber)}::${fiberName(fiber)}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
    // Same props object: the render started here (own state, context or external store), not from the parent.
    const previous = fiber.alternate?.memoizedProps;
    if (fiber.alternate && fiber.memoizedProps === previous) origins.set(key, (origins.get(key) ?? 0) + 1);
    else if (previous && fiber.memoizedProps) {
      const changed = changedProps.get(key) ?? new Map<string, number>();
      for (const prop of Object.keys(fiber.memoizedProps)) {
        if (prop !== "children" && fiber.memoizedProps[prop] !== previous[prop]) changed.set(prop, (changed.get(prop) ?? 0) + 1);
      }
      changedProps.set(key, changed);
    }
  };
  const changedProps = new Map<string, Map<string, number>>();
  const visitMounted = (fiber: Fiber | null) => {
    for (let node = fiber; node; node = node.sibling) {
      if (COMPOSITE_TAGS.has(node.tag)) record(node);
      visitMounted(node.child);
    }
  };
  // A bailed-out subtree keeps the committed child pointer, so only changed child lists are walked.
  const visitUpdated = (next: Fiber, previous: Fiber) => {
    if (didRender(next)) record(next);
    if (next.child === previous.child) return;
    for (let child = next.child; child; child = child.sibling) {
      if (child.alternate) visitUpdated(child, child.alternate);
      else {
        if (COMPOSITE_TAGS.has(child.tag)) record(child);
        visitMounted(child.child);
      }
    }
  };
  let rendererId = 0;
  const hook = {
    supportsFiber: true,
    isDisabled: false,
    renderers: new Map<number, unknown>(),
    inject(renderer: unknown) { rendererId += 1; hook.renderers.set(rendererId, renderer); return rendererId; },
    onCommitFiberRoot(_id: number, root: { current: Fiber }) {
      commits += 1;
      const current = root.current;
      if (current.alternate) visitUpdated(current, current.alternate);
      else visitMounted(current.child);
    },
    onCommitFiberUnmount() {},
    onPostCommitFiberRoot() {},
    onScheduleFiberRoot() {},
    checkDCE() {},
  };
  (globalThis as { __REACT_DEVTOOLS_GLOBAL_HOOK__?: unknown }).__REACT_DEVTOOLS_GLOBAL_HOOK__ = hook;
  return {
    counts: () => new Map(counts),
    origins: () => new Map(origins),
    changedProps: () => new Map(changedProps),
    commits: () => commits,
    reset: () => { counts.clear(); origins.clear(); changedProps.clear(); commits = 0; },
  };
}

/** Nearest ancestor (or self) whose props carry a tab identity, as `tab:<id>`; otherwise `shell`. */
export function tabScope(fiber: Fiber): string {
  for (let node: Fiber | null = fiber; node; node = node.return) {
    const props = node.memoizedProps;
    if (!props || typeof props !== "object") continue;
    const name = fiberName(node);
    if (name === "TabContent") {
      const tab = props.tab as { id?: unknown } | undefined;
      if (typeof tab?.id === "string") return `tab:${tab.id}`;
    }
    if ((name === "TabSessionChat" || name === "TabSessionChatBody") && typeof props.tabId === "string") return `tab:${props.tabId}`;
    if (name === "WorkspaceAppView") return "app";
  }
  return "shell";
}
