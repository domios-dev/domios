import { act, createRef, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { ChatHistoryTopSentinel, type ChatHistoryTopSentinelProps } from "./ChatHistoryTopSentinel";
import type { HistorySentinelObserverFactory } from "./chatHistorySentinelModel";
import { chatSpacerFold } from "./chatSpacerDrift";
import { setUnfoldedChatOlderDrift } from "./chatViewport";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

interface RecordedObserver {
  target: Element | null;
  disconnected: boolean;
  deliver(isIntersecting: boolean): void;
}

function createObserverPort() {
  const instances: RecordedObserver[] = [];
  const createObserver: HistorySentinelObserverFactory = (callback) => {
    const entry: RecordedObserver = {
      target: null,
      disconnected: false,
      deliver(isIntersecting) {
        callback(isIntersecting);
      },
    };
    instances.push(entry);
    return {
      observe(target) {
        entry.target = target;
      },
      disconnect() {
        entry.disconnected = true;
      },
    };
  };
  return { createObserver, instances, latest: () => instances[instances.length - 1] };
}

let root: Root | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
});

async function mount(overrides: Partial<ChatHistoryTopSentinelProps> = {}, rows?: ReactNode) {
  const host = document.createElement("div");
  document.body.append(host);
  const scrollRef = createRef<HTMLDivElement>();
  const port = createObserverPort();
  let loads = 0;

  const baseProps: ChatHistoryTopSentinelProps = {
    scrollRef,
    active: true,
    railsVisible: true,
    hasMore: true,
    loading: false,
    stalled: false,
    olderMessageLabel: "Load previous 100 messages",
    sessionKey: "tab-1:session-1",
    onLoadOlder: () => {
      loads++;
    },
    createObserver: port.createObserver,
    ...overrides,
  };

  root = createRoot(host);
  const render = async (next: Partial<ChatHistoryTopSentinelProps> = {}, nextRows = rows) => {
    const props = { ...baseProps, ...next };
    await act(async () => {
      root!.render(
        <div ref={scrollRef} tabIndex={-1}>
          <ChatHistoryTopSentinel {...props} />
          {nextRows}
        </div>,
      );
    });
  };

  await render();
  return { host, scrollRef, port, render, loads: () => loads };
}

describe("ChatHistoryTopSentinel", () => {
  it.each(["ArrowUp", "PageUp", "Home"])("%s requests older history at the top without a scroll event, only from the transcript", async code => {
    const sources: string[] = [];
    const { host, scrollRef } = await mount({ onLoadOlder: source => { sources.push(source); } },
      <><textarea aria-label="Message" /><div role="menu"><button>Opaque menu action</button></div></>);
    const scroller = scrollRef.current!;
    Object.defineProperties(scroller, { clientHeight: { value: 600 }, scrollHeight: { value: 100 } });
    await act(async () => {
      const input = host.querySelector("textarea")!;
      input.focus(); input.dispatchEvent(new KeyboardEvent("keydown", { code, bubbles: true }));
      const menu = host.querySelector<HTMLButtonElement>('[role="menu"] button')!;
      menu.focus(); menu.dispatchEvent(new KeyboardEvent("keydown", { code, bubbles: true }));
    });
    expect(sources).toEqual([]);
    await act(async () => {
      scroller.focus(); scroller.dispatchEvent(new KeyboardEvent("keydown", { code, bubbles: true }));
    });
    expect(sources).toEqual(["scroll"]);
  });
  it("renders nothing when history is exhausted", async () => {
    const { host, port } = await mount({ hasMore: false });
    expect(host.textContent).toBe("");
    expect(host.querySelector('[data-testid="chat-load-older"]')).toBeNull();
    expect(host.querySelector('[data-testid="chat-history-sentinel"]')).toBeNull();
    expect(host.querySelector('[role="status"]')).toBeNull();
    expect(port.instances).toHaveLength(0);
  });

  it("loads once per intersection reach, stops at exhaustion, and stops when hidden", async () => {
    const { port, render, loads } = await mount();
    expect(port.instances).toHaveLength(1);

    await act(async () => port.latest().deliver(true));
    expect(loads()).toBe(1);

    await act(async () => port.latest().deliver(true));
    expect(loads()).toBe(1);

    await act(async () => port.latest().deliver(false));
    await render({ active: false });
    expect(port.latest().disconnected).toBe(true);
    await act(async () => port.latest().deliver(true));
    expect(loads()).toBe(1);

    await render({ active: true });
    expect(port.instances).toHaveLength(2);
    await act(async () => port.latest().deliver(true));
    expect(loads()).toBe(2);

    await render({ hasMore: false });
    expect(port.latest().disconnected).toBe(true);
    await act(async () => port.latest().deliver(true));
    expect(loads()).toBe(2);
  });

  it("requests the older page when an upward gesture settles at the top after folding drift", async () => {
    const userScrollingRef = { current: true };
    const requests: string[] = [];
    const { port, render, scrollRef } = await mount({
      gestureOwned: true,
      userScrollingRef,
      onLoadOlder: source => {
        requests.push(source);
        return source === "scroll";
      },
    });
    const scroller = scrollRef.current!;
    scroller.scrollTop = 90;
    await act(async () => scroller.dispatchEvent(new Event("scroll")));
    await act(async () => port.latest().deliver(true));
    await act(async () => {
      scroller.scrollTop = 60;
      scroller.dispatchEvent(new Event("scroll"));
      port.latest().deliver(false);
    });
    expect(requests).toEqual(["sentinel", "sentinel"]);

    userScrollingRef.current = false;
    scroller.scrollTop += chatSpacerFold(0, 60).scrollBy;
    await render({ gestureOwned: false });
    expect(scroller.scrollTop).toBe(0);
    expect(requests).toEqual(["sentinel", "sentinel", "scroll"]);
    await act(async () => port.latest().deliver(true));
    expect(requests).toEqual(["sentinel", "sentinel", "scroll"]);
  });

  it("exposes a keyboard-reachable control with visible label-in-name and a single polite deferred loader", async () => {
    const { host, render, loads } = await mount();
    const button = host.querySelector<HTMLButtonElement>('[data-testid="chat-load-older"]');
    expect(button).not.toBeNull();
    expect(button?.textContent).toBe("Load previous 100 messages");
    expect(button?.hasAttribute("aria-label")).toBe(false);

    await act(async () => button!.click());
    expect(loads()).toBe(1);

    await render({ loading: true });
    const statuses = host.querySelectorAll('[role="status"]');
    expect(statuses).toHaveLength(1);
    const status = host.querySelector('[data-testid="chat-history-loading"]');
    expect(status?.getAttribute("role")).toBe("status");
    expect(status?.getAttribute("aria-live")).toBe("polite");
    expect(status?.getAttribute("aria-label")).toBe("Loading earlier messages");
    expect(status?.closest('[data-transition-state="present"]')).not.toBeNull();

    const loadingButton = host.querySelector<HTMLButtonElement>('[data-testid="chat-load-older"]');
    expect(loadingButton?.getAttribute("aria-disabled")).toBe("true");
    expect(loadingButton?.hasAttribute("aria-busy")).toBe(false);
    await act(async () => loadingButton!.click());
    expect(loads()).toBe(1);
  });

  it("keeps the focused button visible with inline dots and aria-busy during loading, then hands off focus at exhaustion", async () => {
    const { host, render } = await mount(
      {},
      <div data-message-id="m-1" tabIndex={-1}>
        First row
      </div>,
    );
    const button = host.querySelector<HTMLButtonElement>('[data-testid="chat-load-older"]')!;
    await act(async () => button.focus());
    expect(document.activeElement).toBe(button);

    await render({ loading: true });
    expect(document.activeElement).toBe(button);
    expect(button.getAttribute("aria-busy")).toBe("true");
    expect(button.getAttribute("aria-disabled")).toBe("true");
    expect(button.querySelector('[data-testid="chat-history-loading-inline"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="chat-history-loading"]')).toBeNull();
    expect(host.querySelectorAll('[role="status"]')).toHaveLength(0);

    await render({ loading: false, hasMore: false });
    const firstRow = host.querySelector<HTMLElement>('[data-message-id="m-1"]');
    expect(document.activeElement).toBe(firstRow);
  });

  it("falls back to focusing the transcript container when no message row exists at exhaustion", async () => {
    const { host, scrollRef, render } = await mount();
    const button = host.querySelector<HTMLButtonElement>('[data-testid="chat-load-older"]')!;
    await act(async () => button.focus());
    expect(document.activeElement).toBe(button);

    await render({ hasMore: false });
    expect(document.activeElement).toBe(scrollRef.current);
  });

  it("keeps one observer across re-renders with new callback identities and does not re-trigger", async () => {
    const { port, render, loads } = await mount();
    expect(port.instances).toHaveLength(1);

    await act(async () => port.latest().deliver(true));
    expect(loads()).toBe(1);

    let secondLoads = 0;
    await render({
      onLoadOlder: () => {
        secondLoads++;
      },
    });
    expect(port.instances).toHaveLength(1);
    await act(async () => port.latest().deliver(true));
    expect(loads()).toBe(1);
    expect(secondLoads).toBe(0);

    await act(async () => port.latest().deliver(false));
    await act(async () => port.latest().deliver(true));
    expect(secondLoads).toBe(1);
  });

  it("keeps the stalled_cursor error notice and halts auto-loading while stalled", async () => {
    const { host, port, loads } = await mount({ stalled: true });
    expect(host.textContent).toContain("Older history could not be read.");
    await act(async () => port.latest().deliver(true));
    expect(loads()).toBe(0);
  });

  it("suspends sentinel auto-load while Load earlier is focused and distinguishes manual from sentinel loads", async () => {
    const sources: Array<string | undefined> = [];
    const { host, port } = await mount({
      onLoadOlder: (source) => {
        sources.push(source);
      },
    });
    const button = host.querySelector<HTMLButtonElement>('[data-testid="chat-load-older"]')!;
    await act(async () => {
      button.focus();
      port.latest().deliver(true);
    });
    expect(sources).toEqual([]);

    await act(async () => button.click());
    expect(sources).toEqual(["manual"]);

    await act(async () => button.blur());
    expect(sources).toEqual(["manual"]);

    await act(async () => {
      port.latest().deliver(false);
      port.latest().deliver(true);
    });
    expect(sources).toEqual(["manual", "sentinel"]);
  });

  it("never loads or calls onReadUp on upward scrolling when not resting and not near the top", async () => {
    const userScrollingRef = { current: true };
    const sources: string[] = [];
    let wakes = 0;
    const { scrollRef } = await mount({
      resting: false,
      userScrollingRef,
      onReadUp: () => { wakes += 1; },
      onLoadOlder: (source) => { sources.push(source); },
    });
    const scroller = scrollRef.current!;
    Object.defineProperties(scroller, { clientHeight: { value: 800 }, scrollHeight: { value: 8000 } });
    scroller.scrollTop = 7200;
    await act(async () => {
      scroller.dispatchEvent(new Event("scroll"));
      scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, bubbles: true }));
      scroller.scrollTop = 7100;
      scroller.dispatchEvent(new Event("scroll"));
      scroller.scrollTop = 7000;
      scroller.dispatchEvent(new Event("scroll"));
      scroller.focus();
      scroller.dispatchEvent(new KeyboardEvent("keydown", { code: "ArrowUp", bubbles: true }));
    });
    expect(wakes).toBe(0);
    expect(sources).toEqual([]);
  });

  it("wakes resting history at most once per upward gesture without loading when not near the top", async () => {
    const userScrollingRef = { current: true };
    const sources: string[] = [];
    let wakes = 0;
    const { scrollRef, render } = await mount({
      resting: true,
      userScrollingRef,
      onReadUp: () => { wakes += 1; },
      onLoadOlder: (source) => { sources.push(source); },
    });
    const scroller = scrollRef.current!;
    Object.defineProperties(scroller, { clientHeight: { value: 800 }, scrollHeight: { value: 8000 } });
    scroller.scrollTop = 7200;
    await act(async () => {
      scroller.dispatchEvent(new Event("scroll"));
      scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, bubbles: true }));
      scroller.scrollTop = 7100;
      scroller.dispatchEvent(new Event("scroll"));
      scroller.scrollTop = 7000;
      scroller.dispatchEvent(new Event("scroll"));
    });
    expect(wakes).toBe(1);
    expect(sources).toEqual([]);

    await render({ resting: false, userScrollingRef, onReadUp: () => { wakes += 1; }, onLoadOlder: (source) => { sources.push(source); } });
    await act(async () => {
      scroller.scrollTop = 6900;
      scroller.dispatchEvent(new Event("scroll"));
    });
    expect(wakes).toBe(1);
    expect(sources).toEqual([]);
  });

  it("fills a newly opened following chat until three viewports of content exist, then stops", async () => {
    const followTailRef = { current: true };
    const sources: string[] = [];
    let currentScrollHeight = 801;
    const host = document.createElement("div");
    document.body.append(host);
    const scrollRef = createRef<HTMLDivElement>();
    const port = createObserverPort();
    root = createRoot(host);

    const attachBox = (el: HTMLDivElement | null) => {
      (scrollRef as { current: HTMLDivElement | null }).current = el;
      if (el && !Object.prototype.hasOwnProperty.call(el, "scrollHeight")) {
        Object.defineProperties(el, {
          clientHeight: { configurable: true, get: () => 800 },
          scrollHeight: { configurable: true, get: () => currentScrollHeight },
        });
      }
    };

    const renderWith = async (loading: boolean) => {
      await act(async () => {
        root!.render(
          <div ref={attachBox} tabIndex={-1}>
            <ChatHistoryTopSentinel
              scrollRef={scrollRef}
              active
              railsVisible
              hasMore
              loading={loading}
              stalled={false}
              followTailRef={followTailRef}
              olderMessageLabel="Load previous"
              sessionKey="tab-open:s-1"
              onLoadOlder={(source) => { sources.push(source); return true; }}
              createObserver={port.createObserver}
            />
          </div>,
        );
      });
    };

    await renderWith(false);
    expect(sources).toEqual(["short_fill"]);

    await renderWith(true);
    currentScrollHeight = 1700;
    await renderWith(false);
    expect(sources).toEqual(["short_fill", "short_fill"]);

    await renderWith(true);
    currentScrollHeight = 2500;
    await renderWith(false);
    expect(sources).toEqual(["short_fill", "short_fill"]);
  });

  it("stops opening short_fill without looping once fillExhausted is true below three viewports", async () => {
    const followTailRef = { current: true };
    const sources: string[] = [];
    const host = document.createElement("div");
    document.body.append(host);
    const scrollRef = createRef<HTMLDivElement>();
    const port = createObserverPort();
    root = createRoot(host);

    const attachBox = (el: HTMLDivElement | null) => {
      (scrollRef as { current: HTMLDivElement | null }).current = el;
      if (el && !Object.prototype.hasOwnProperty.call(el, "scrollHeight")) {
        Object.defineProperties(el, {
          clientHeight: { configurable: true, get: () => 800 },
          scrollHeight: { configurable: true, get: () => 1500 },
        });
      }
    };

    await act(async () => {
      root!.render(
        <div ref={attachBox} tabIndex={-1}>
          <ChatHistoryTopSentinel
            scrollRef={scrollRef}
            active
            railsVisible
            hasMore
            loading={false}
            fillExhausted
            stalled={false}
            followTailRef={followTailRef}
            olderMessageLabel="Load previous"
            sessionKey="tab-exhausted:s-1"
            onLoadOlder={(source) => { sources.push(source); return false; }}
            createObserver={port.createObserver}
          />
        </div>,
      );
    });
    expect(sources).toEqual([]);
  });

  it("does not stack pages while older drift is unfolded, and starts the next load in the same frame after a short fold", async () => {
    const followTailRef = { current: false };
    const sources: string[] = [];
    const host = document.createElement("div");
    document.body.append(host);
    const scrollRef = createRef<HTMLDivElement>();
    const port = createObserverPort();
    root = createRoot(host);
    let currentScrollTop = 1000;

    const attachBox = (el: HTMLDivElement | null) => {
      (scrollRef as { current: HTMLDivElement | null }).current = el;
      if (el && !Object.prototype.hasOwnProperty.call(el, "scrollHeight")) {
        Object.defineProperties(el, {
          clientHeight: { configurable: true, get: () => 800 },
          scrollHeight: { configurable: true, get: () => 6000 },
          scrollTop: { configurable: true, get: () => currentScrollTop, set: (v: number) => { currentScrollTop = v; } },
        });
      }
    };

    const render = async (loading: boolean) => {
      await act(async () => {
        root!.render(
          <div ref={attachBox} tabIndex={-1}>
            <ChatHistoryTopSentinel
              scrollRef={scrollRef}
              active
              railsVisible
              hasMore
              loading={loading}
              stalled={false}
              followTailRef={followTailRef}
              olderMessageLabel="Load previous"
              sessionKey="tab-fold-gate:s-1"
              onLoadOlder={(source) => { sources.push(source); return true; }}
              createObserver={port.createObserver}
            />
          </div>,
        );
      });
    };

    await render(false);
    const scroller = scrollRef.current!;
    // Page 1 is already unfolded in negative drift: sentinel intersection must not stack Page 2.
    setUnfoldedChatOlderDrift(scroller, true);
    await act(async () => { port.latest()?.deliver(true); });
    expect(sources).toEqual([]);

    // Short page folds to scrollTop 1300 (<= 2 * 800): next load starts synchronously in the same frame, not after scrollend.
    currentScrollTop = 1300;
    await act(async () => { setUnfoldedChatOlderDrift(scroller, false); });
    expect(sources).toEqual(["sentinel"]);

    // Large page arrives and folds far from the top (scrollTop 4500 > 2 * 800): re-observes without firing a false load.
    await render(true);
    setUnfoldedChatOlderDrift(scroller, true);
    await render(false);
    await act(async () => { port.latest()?.deliver(true); });
    expect(sources).toEqual(["sentinel"]);

    const observersBefore = port.instances.length;
    currentScrollTop = 4500;
    await act(async () => { setUnfoldedChatOlderDrift(scroller, false); });
    expect(sources).toEqual(["sentinel"]);
    expect(port.instances.length).toBeGreaterThan(observersBefore);
  });
});
