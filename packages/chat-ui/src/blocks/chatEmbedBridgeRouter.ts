export const EMBED_APP_PROTOCOL = "domios.app/1" as const;

const EMBED_THEME_VARS = [
  "--ct-bg",
  "--ct-fg",
  "--ct-surface",
  "--ct-bg-elev",
  "--ct-bg-hover",
  "--ct-bg-active",
  "--ct-bg-selected",
  "--ct-sidebar-bg",
  "--ct-titlebar-bg",
  "--ct-border",
  "--ct-border-subtle",
  "--ct-border-default",
  "--ct-input-border",
  "--ct-hover",
  "--ct-active",
  "--ct-accent",
  "--ct-on-accent",
  "--ct-muted",
  "--ct-muted-fg",
  "--ct-ok",
  "--ct-warn",
  "--ct-err",
  "--ct-red",
  "--ct-green",
  "--ct-yellow",
  "--ct-blue",
  "--ct-font-ui",
  "--ct-font-mono",
  "--ct-font-size-sm",
  "--ct-font-size-meta",
  "--ct-font-size-lg",
] as const;

export interface EmbedThemeSnapshot {
  mode: "light" | "dark";
  vars: Record<string, string>;
}

export function collectEmbedTheme(): EmbedThemeSnapshot {
  if (typeof document === "undefined" || typeof getComputedStyle !== "function") {
    return { mode: "dark", vars: {} };
  }
  const root = document.documentElement;
  const computed = getComputedStyle(root);
  const vars: Record<string, string> = {};
  for (let i = 0; i < root.style.length; i += 1) {
    const name = root.style.item(i);
    if (!name.startsWith("--ct-")) continue;
    const val = root.style.getPropertyValue(name).trim() || computed.getPropertyValue(name).trim();
    if (val) vars[name] = val;
  }
  for (const name of EMBED_THEME_VARS) {
    if (vars[name]) continue;
    const val = computed.getPropertyValue(name).trim();
    if (val) vars[name] = val;
  }
  const mode = root.dataset.ctTheme === "light" || root.style.colorScheme === "light" ? "light" : "dark";
  return { mode, vars };
}

/** Fails closed: a registration without a concrete origin never receives messages. */
export function isEmbedMessageOrigin(eventOrigin: string, targetOrigin: string): boolean {
  return targetOrigin !== "" && targetOrigin !== "*" && targetOrigin !== "null" && eventOrigin === targetOrigin;
}

export interface EmbedBridgeRegistration {
  iframe: HTMLIFrameElement;
  targetOrigin: string;
  /** Per-frame secret nonce for opaque `/app-frames/<ticket>/...` embeds; omitted on desktop/local. */
  remoteFrameNonce?: string | null;
  onPortReady?: (port: MessagePort) => void;
  onMessage: (data: Record<string, unknown>) => void;
  onTheme: (theme: EmbedThemeSnapshot) => void;
}

/**
 * Single global `window` message router + single global theme `MutationObserver` + shared
 * per-scroller `IntersectionObserver` pool so 60 or 600 embeds never multiply global listeners.
 */
export function createEmbedBridgeRouter() {
  const byFrame = new Set<EmbedBridgeRegistration>();
  const opaquePorts = new Map<EmbedBridgeRegistration, MessagePort>();
  let messageAttached = false;
  let themeObserver: MutationObserver | null = null;

  const scrollerPools = new Map<Element | null, {
    observer: IntersectionObserver;
    callbacks: Map<Element, (visible: boolean) => void>;
  }>();

  const closePortFor = (reg: EmbedBridgeRegistration) => {
    const existing = opaquePorts.get(reg);
    if (!existing) return;
    opaquePorts.delete(reg);
    try {
      existing.onmessage = null;
      existing.close();
    } catch {
      // ignore
    }
  };

  const onWindowMessage = (event: MessageEvent) => {
    if (!event.data || typeof event.data !== "object") return;
    const data = event.data as Record<string, unknown>;
    if (data.protocol !== undefined && data.protocol !== EMBED_APP_PROTOCOL) return;
    if (typeof data.type !== "string") return;
    for (const reg of byFrame) {
      if (reg.iframe.contentWindow && event.source === reg.iframe.contentWindow) {
        if (reg.remoteFrameNonce) {
          if (data.type !== "domios:bridge-port") return;
          if (
            event.origin !== "null" ||
            typeof data.frameNonce !== "string" ||
            data.frameNonce !== reg.remoteFrameNonce ||
            event.ports.length !== 1
          ) {
            for (const port of event.ports) {
              try { port.close(); } catch { /* noop */ }
            }
            return;
          }
          closePortFor(reg);
          const port = event.ports[0];
          opaquePorts.set(reg, port);
          port.onmessage = (portEvent: MessageEvent) => {
            if (opaquePorts.get(reg) !== port) return;
            if (!portEvent.data || typeof portEvent.data !== "object") return;
            const payload = portEvent.data as Record<string, unknown>;
            if (payload.protocol !== undefined && payload.protocol !== EMBED_APP_PROTOCOL) return;
            if (typeof payload.type !== "string") return;
            reg.onMessage(payload);
          };
          if (typeof port.start === "function") port.start();
          reg.onPortReady?.(port);
          return;
        }
        // The frame's window and its exact origin: a frame that navigated elsewhere is not the app.
        if (isEmbedMessageOrigin(event.origin, reg.targetOrigin)) reg.onMessage(data);
        return;
      }
    }
  };

  function ensureGlobalHooks(): void {
    if (typeof window === "undefined") return;
    if (!messageAttached) {
      window.addEventListener("message", onWindowMessage);
      messageAttached = true;
    }
    if (!themeObserver && typeof MutationObserver !== "undefined" && typeof document !== "undefined") {
      themeObserver = new MutationObserver(() => {
        if (byFrame.size === 0) return;
        const theme = collectEmbedTheme();
        for (const reg of byFrame) reg.onTheme(theme);
      });
      themeObserver.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["style", "data-ct-theme", "class"],
      });
    }
  }

  function releaseGlobalHooksIfUnused(): void {
    if (byFrame.size > 0) return;
    if (messageAttached && typeof window !== "undefined") {
      window.removeEventListener("message", onWindowMessage);
      messageAttached = false;
    }
    if (themeObserver) {
      themeObserver.disconnect();
      themeObserver = null;
    }
  }

  return {
    registerFrame(reg: EmbedBridgeRegistration): () => void {
      byFrame.add(reg);
      ensureGlobalHooks();
      return () => {
        closePortFor(reg);
        byFrame.delete(reg);
        releaseGlobalHooksIfUnused();
      };
    },

    observeVisibility(
      element: Element,
      root: Element | null,
      onChange: (visible: boolean) => void,
    ): () => void {
      if (typeof IntersectionObserver === "undefined") {
        onChange(true);
        return () => {};
      }
      let pool = scrollerPools.get(root);
      if (!pool) {
        const callbacks = new Map<Element, (visible: boolean) => void>();
        const observer = new IntersectionObserver(
          (entries) => {
            for (const entry of entries) {
              callbacks.get(entry.target)?.(entry.isIntersecting);
            }
          },
          { root, threshold: 0 },
        );
        pool = { observer, callbacks };
        scrollerPools.set(root, pool);
      }
      pool.callbacks.set(element, onChange);
      pool.observer.observe(element);
      return () => {
        const activePool = scrollerPools.get(root);
        if (!activePool) return;
        activePool.callbacks.delete(element);
        activePool.observer.unobserve(element);
        if (activePool.callbacks.size === 0) {
          activePool.observer.disconnect();
          scrollerPools.delete(root);
        }
      };
    },

    getDiagnostics() {
      let observedElements = 0;
      for (const pool of scrollerPools.values()) observedElements += pool.callbacks.size;
      return {
        registeredFrames: byFrame.size,
        windowMessageListeners: messageAttached ? 1 : 0,
        themeObservers: themeObserver ? 1 : 0,
        intersectionObservers: scrollerPools.size,
        observedElements,
      };
    },

    reset(): void {
      for (const reg of byFrame) closePortFor(reg);
      byFrame.clear();
      releaseGlobalHooksIfUnused();
      for (const pool of scrollerPools.values()) pool.observer.disconnect();
      scrollerPools.clear();
    },
  };
}

export const embedBridgeRouter = createEmbedBridgeRouter();
