import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { ArrowDown, ArrowLeft, CheckCircle2, Image as ImageIcon, MessageSquarePlus, Moon, Plus, Radio, RotateCcw, Sun, X, Zap } from "lucide-react";
import type { NormalizedChatMessage } from "@codeterm/chat-core";
import {
  ChatBlockActivityProvider,
  ChatBlockHostProvider,
  ChatHighlightBudgetProvider,
  CompactToolRowsProvider,
  GuideNavigationProvider,
  LocalArtifactScope,
  MessageBubble,
  configureCanvasFilePort,
  configureHtmlFileLoader,
  configureLocalArtifactLoader,
  configureLocalArtifactOpener,
  type ChatBlockHost,
  type ChatMentionValue,
  type ChoiceBlockState,
  type LiveBindingSource,
} from "@codeterm/chat-ui";
import {
  MediaLeaseProvider,
  configureMediaLeaseLoader,
} from "../../../packages/chat-ui/src/blocks/mediaLease";
import {
  configureMediaInspector,
  type MediaInspectorTarget,
} from "../../../packages/chat-ui/src/blocks/mediaInspector";
import type { ChatWallpaper } from "../../../gen/ChatWallpaper";
import type { ThemeConfig } from "../../lib/types";
import { DEFAULT_THEME, isLightColor, themeToCSS } from "../../lib/themeCss";
import { wallpaperRenderStyle } from "../../lib/chatWallpaper";
import { ChatWallpaperBackdrop, ChatWallpaperContext } from "../Terminal/ChatWallpaperBackdrop";
import { ChatDeliveryState } from "../Terminal/ChatDeliveryState";
import { MediaInspectorView } from "../Terminal/tabPanel/MediaInspectorView";
import { SidePanelFrame } from "../Canvas/planView/SidePanelFrame";
import { AgentIcon } from "../AgentIcon";
import {
  ASSISTANT_LONG_CONTENT,
  ASSISTANT_MEDIUM_MESSAGE,
  ASSISTANT_SHORT_MESSAGE,
  CODE_LONG_MESSAGE,
  CODE_SHORT_MESSAGE,
  INBOUND_MESSAGES,
  MERMAID_MESSAGE,
  RICH_BLOCK_MESSAGES,
  SHOWCASE_SECTIONS,
  SHOWCASE_TAB_DIRECTORY,
  STREAMING_EXTRA_CHUNKS,
  THINKING_LONG_MESSAGE,
  THINKING_SHORT_MESSAGE,
  USER_DELIVERY_ITEMS,
  USER_MESSAGES,
  buildShowcaseToolTimeline,
  type ShowcaseSectionMeta,
} from "./showcaseFixtures";
import {
  createShowcaseMediaRegistry,
  type ShowcaseMediaRegistry,
} from "./showcaseMediaFixtures";
import {
  MemoStressRow,
  STREAM_BURST_TOKENS,
  ShowcasePerfHud,
  ShowcaseQueueStack,
  generateStressMessages,
  makeFloodInboundMessage,
  type QueueStackCount,
} from "./showcaseStress";

const SHOWCASE_TAB_ID = "showcase-tab";

const LIGHT_THEME: ThemeConfig = {
  ...DEFAULT_THEME,
  name: "github-light",
  background: "#f6f8fa",
  foreground: "#1f2328",
  cursor: "#0969da",
  selection: "#b6e3ff",
  black: "#24292f",
  red: "#cf222e",
  green: "#1a7f37",
  yellow: "#9a6700",
  blue: "#0969da",
  magenta: "#8250df",
  cyan: "#1b7c83",
  white: "#6e7781",
  bright_black: "#57606a",
  bright_red: "#a40e26",
  bright_green: "#2da44e",
  bright_yellow: "#bf8700",
  bright_blue: "#218bff",
  bright_magenta: "#a475f9",
  bright_cyan: "#3192aa",
  bright_white: "#8c959f",
};

const SHOWCASE_WALLPAPER_DARK: ChatWallpaper = {
  background: { pattern: "domios", opacity: 0.22 },
  palette: "aurora",
  fill: { preset: "midnight", mode: "gradient" },
};

const SHOWCASE_WALLPAPER_LIGHT: ChatWallpaper = {
  background: { pattern: "domios", opacity: 0.16 },
  palette: "ocean",
  fill: { preset: "midnight", mode: "gradient" },
};

const SHOWCASE_GUIDE_SECTIONS = [
  {
    id: "chat-blocks",
    title: "Chat Blocks & Rich Media",
    subtitle: "Interactive reference for <ds-image>, <ds-audio>, <ds-video>, <ds-model3d>, <ds-compare>, <ds-canvas>, and <ds-choice>.",
  },
  {
    id: "phone",
    title: "Phone & Web Access",
    subtitle: "Control Domios from mobile or browser sessions.",
  },
] as const;

export function isChatShowcaseRoute(search = typeof window !== "undefined" ? window.location.search : ""): boolean {
  return new URLSearchParams(search).get("prototype") === "chat-showcase";
}

interface ActionToast {
  id: number;
  text: string;
}

class ShowcaseChoiceStore {
  private readonly states = new Map<string, ChoiceBlockState>();
  private readonly listeners = new Set<() => void>();

  constructor() {
    this.reset();
  }

  reset(): void {
    this.states.clear();
    this.states.set("sc-block-choice-open", { reply: null });
    this.states.set("sc-block-choice-done", { reply: "Ship dark + light" });
    this.emit();
  }

  private emit(): void {
    for (const listener of this.listeners) listener();
  }

  readonly binding: LiveBindingSource<ChoiceBlockState | null> = {
    subscribe: (listener) => {
      this.listeners.add(listener);
      return () => {
        this.listeners.delete(listener);
      };
    },
    read: (messageId) => this.states.get(messageId) ?? null,
    refresh: () => {},
  };

  choose(messageId: string, label: string): boolean {
    const existing = this.states.get(messageId);
    if (!existing || existing.reply) return false;
    this.states.set(messageId, { reply: label });
    this.emit();
    return true;
  }
}

function createMentionBinding(): LiveBindingSource<ChatMentionValue | null> {
  const cache = new Map<string, ChatMentionValue>();
  for (const [id, entry] of Object.entries(SHOWCASE_TAB_DIRECTORY)) {
    const value: ChatMentionValue = {
      id,
      kind: "tab",
      title: entry.title,
      tabKind: "agent",
      providerName: entry.providerName,
      role: entry.role,
      workspaceName: "domios",
      activity: entry.activity,
    };
    cache.set(JSON.stringify([SHOWCASE_TAB_ID, "tab", id]), value);
    cache.set(JSON.stringify(["", "tab", id]), value);
  }
  return {
    subscribe: () => () => {},
    read: (key) => cache.get(key) ?? null,
    refresh: () => {},
  };
}

function SectionHeader({ section }: { section: ShowcaseSectionMeta }) {
  return (
    <div
      id={section.id}
      data-testid={`showcase-section-${section.id}`}
      className="ct-chat-message-row mb-3 mt-8 first:mt-2 scroll-mt-4 border-b pb-2"
      style={{ borderColor: "var(--ct-border)" }}
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="m-0 text-sm font-semibold tracking-tight" style={{ color: "var(--ct-fg)" }}>
          {section.label}
        </h2>
        <span className="text-[11px]" style={{ color: "var(--ct-muted-fg)" }}>
          {section.description}
        </span>
      </div>
    </div>
  );
}

export function ChatShowcase() {
  const [themeMode, setThemeMode] = useState<"dark" | "light">("dark");
  const [wallpaperOn, setWallpaperOn] = useState(false);
  const [streamingDemo, setStreamingDemo] = useState(false);
  const [streamStep, setStreamStep] = useState(0);
  const [streamBurst, setStreamBurst] = useState(false);
  const [burstTokenCount, setBurstTokenCount] = useState(0);
  const [stressMessages, setStressMessages] = useState<NormalizedChatMessage[]>([]);
  const [floodMessages, setFloodMessages] = useState<NormalizedChatMessage[]>([]);
  const [floodActive, setFloodActive] = useState(false);
  const [unseenFloodCount, setUnseenFloodCount] = useState(0);
  const [queueCount, setQueueCount] = useState<QueueStackCount>(0);
  const [lastCommitMs, setLastCommitMs] = useState(0);
  const [inspectorTarget, setInspectorTarget] = useState<MediaInspectorTarget | null>(null);
  const [toast, setToast] = useState<ActionToast | null>(null);
  const [choiceResetKey, setChoiceResetKey] = useState(0);

  const surfaceRef = useRef<HTMLDivElement>(null);
  const inspectorRef = useRef<HTMLElement>(null);
  const toastCounter = useRef(0);
  const floodTimerRef = useRef<number | null>(null);
  const floodSeqRef = useRef(0);
  const isPinnedToBottomRef = useRef(true);
  const commitStartRef = useRef<number | null>(null);

  const [registry, setRegistry] = useState<ShowcaseMediaRegistry>(() => createShowcaseMediaRegistry());
  const choiceStore = useMemo(() => new ShowcaseChoiceStore(), []);
  const mentionBinding = useMemo(() => createMentionBinding(), []);
  const toolTimeline = useMemo(() => buildShowcaseToolTimeline(), []);

  const baseMessageCount =
    USER_MESSAGES.length +
    USER_DELIVERY_ITEMS.length +
    INBOUND_MESSAGES.length +
    3 + // short, medium, long assistant
    2 + // short, long thinking
    toolTimeline.length +
    3 + // short code, long code, mermaid
    RICH_BLOCK_MESSAGES.length;
  const totalMessageCount = baseMessageCount + stressMessages.length + floodMessages.length;

  const fireAction = useCallback((text: string) => {
    toastCounter.current += 1;
    setToast({ id: toastCounter.current, text });
  }, []);

  const openInspector = useCallback(
    (target: MediaInspectorTarget) => {
      setInspectorTarget(target);
      fireAction(`Action fired: inspect -> "${target.kind}: ${target.label ?? target.src ?? target.after ?? "media"}"`);
    },
    [fireAction],
  );

  // Configure offline loaders before child effects run, and revoke Blob URLs cleanly on unmount.
  useLayoutEffect(() => {
    const active = registry.isDisposed() ? createShowcaseMediaRegistry() : registry;
    if (active !== registry) {
      setRegistry(active);
      return;
    }
    configureLocalArtifactLoader((path, kind) => active.loadLocalArtifact(path, kind));
    configureHtmlFileLoader((path) => active.loadHtmlFile(path));
    configureCanvasFilePort(active.canvasFilePort);
    configureMediaLeaseLoader((tabId, path) => active.leaseMedia(tabId, path));
    configureMediaInspector(openInspector);
    configureLocalArtifactOpener(
      async (path) => {
        fireAction(`Action fired: openFile -> "${path}"`);
      },
      () => true,
    );
    return () => {
      active.dispose();
      configureLocalArtifactLoader(null);
      configureHtmlFileLoader(null);
      configureCanvasFilePort(null);
      configureMediaLeaseLoader(null);
      configureMediaInspector(null);
      configureLocalArtifactOpener(null);
    };
  }, [registry, openInspector, fireAction]);

  // Record actual React commit latency after stress/burst/flood updates.
  useLayoutEffect(() => {
    const started = commitStartRef.current;
    if (started === null) return;
    commitStartRef.current = null;
    const elapsed = Math.max(0.1, performance.now() - started);
    setLastCommitMs(Number(elapsed.toFixed(1)));
  }, [stressMessages.length, floodMessages.length, burstTokenCount]);

  // Keep pinned at bottom during flood when the user is already at the bottom.
  useLayoutEffect(() => {
    if (floodMessages.length === 0) return;
    const surface = surfaceRef.current;
    if (!surface) return;
    if (isPinnedToBottomRef.current) {
      surface.scrollTop = surface.scrollHeight;
    }
  }, [floodMessages.length]);

  // Clean up any active agent flood timer on unmount.
  useEffect(() => {
    return () => {
      if (floodTimerRef.current !== null) {
        window.clearInterval(floodTimerRef.current);
        floodTimerRef.current = null;
      }
    };
  }, []);

  // Live streaming simulation for the >1100px long assistant message.
  useEffect(() => {
    if (!streamingDemo) {
      setStreamStep(0);
      return;
    }
    const timer = window.setInterval(() => {
      commitStartRef.current = performance.now();
      setStreamStep((prev) => (prev < STREAMING_EXTRA_CHUNKS.length ? prev + 1 : 0));
    }, 900);
    return () => window.clearInterval(timer);
  }, [streamingDemo]);

  // Rapid 30ms token burst into the >1100px assistant message.
  useEffect(() => {
    if (!streamBurst) {
      setBurstTokenCount(0);
      return;
    }
    const timer = window.setInterval(() => {
      commitStartRef.current = performance.now();
      setBurstTokenCount((prev) => (prev < STREAM_BURST_TOKENS.length ? prev + 1 : 1));
    }, 30);
    return () => window.clearInterval(timer);
  }, [streamBurst]);

  const isStreamingActive = streamingDemo || streamBurst;

  const longAssistantMessage = useMemo(() => {
    const extraDemo = streamingDemo ? STREAMING_EXTRA_CHUNKS.slice(0, streamStep).join("") : "";
    const extraBurst = streamBurst ? STREAM_BURST_TOKENS.slice(0, burstTokenCount).join("") : "";
    return {
      id: "sc-asst-long",
      type: "assistant" as const,
      timestamp: "2026-11-29T14:17:00.000Z",
      content: `${ASSISTANT_LONG_CONTENT}${extraDemo}${extraBurst}`,
    };
  }, [streamingDemo, streamStep, streamBurst, burstTokenCount]);

  const handleSurfaceScroll = useCallback(() => {
    const surface = surfaceRef.current;
    if (!surface) return;
    const distanceFromBottom = surface.scrollHeight - surface.scrollTop - surface.clientHeight;
    const atBottom = distanceFromBottom <= 48;
    isPinnedToBottomRef.current = atBottom;
    if (atBottom) setUnseenFloodCount(0);
  }, []);

  const jumpToBottom = useCallback(() => {
    const surface = surfaceRef.current;
    if (surface) {
      surface.scrollTop = surface.scrollHeight;
    }
    isPinnedToBottomRef.current = true;
    setUnseenFloodCount(0);
  }, []);

  const appendStressBatch = useCallback(() => {
    commitStartRef.current = performance.now();
    setStressMessages((prev) => [...prev, ...generateStressMessages(prev.length, 100)]);
    fireAction('Action fired: stress -> "appended +100 mixed messages"');
  }, [fireAction]);

  const startAgentFlood = useCallback(() => {
    if (floodTimerRef.current !== null) {
      window.clearInterval(floodTimerRef.current);
      floodTimerRef.current = null;
    }
    const surface = surfaceRef.current;
    if (surface) {
      const distanceFromBottom = surface.scrollHeight - surface.scrollTop - surface.clientHeight;
      isPinnedToBottomRef.current = distanceFromBottom <= 48;
    }
    setFloodActive(true);
    let sent = 0;
    const emitOne = () => {
      sent += 1;
      const seq = floodSeqRef.current;
      floodSeqRef.current += 1;
      commitStartRef.current = performance.now();
      setFloodMessages((prev) => [...prev, makeFloodInboundMessage(seq)]);
      if (!isPinnedToBottomRef.current) {
        setUnseenFloodCount((prev) => prev + 1);
      }
      if (sent >= 10 && floodTimerRef.current !== null) {
        window.clearInterval(floodTimerRef.current);
        floodTimerRef.current = null;
        setFloodActive(false);
      }
    };
    emitOne();
    floodTimerRef.current = window.setInterval(emitOne, 120);
    fireAction('Action fired: agentFlood -> "dripping 10 inbound agent messages (120ms)"');
  }, [fireAction]);

  const resetStressWorkbench = useCallback(() => {
    if (floodTimerRef.current !== null) {
      window.clearInterval(floodTimerRef.current);
      floodTimerRef.current = null;
    }
    setFloodActive(false);
    setStreamBurst(false);
    setStreamingDemo(false);
    setBurstTokenCount(0);
    setStreamStep(0);
    setStressMessages([]);
    setFloodMessages([]);
    setUnseenFloodCount(0);
    setQueueCount(0);
    setLastCommitMs(0);
    fireAction('Action fired: stressReset -> "cleared stress messages, flood, burst, and queue"');
  }, [fireAction]);

  const theme = themeMode === "light" ? LIGHT_THEME : DEFAULT_THEME;
  const light = isLightColor(theme.background);
  const themeVars = useMemo(() => themeToCSS(theme) as CSSProperties, [theme]);
  const wallpaperStyle = useMemo(
    () =>
      wallpaperOn
        ? (wallpaperRenderStyle(theme, light ? SHOWCASE_WALLPAPER_LIGHT : SHOWCASE_WALLPAPER_DARK, light) as CSSProperties)
        : undefined,
    [theme, light, wallpaperOn],
  );

  const resolveTabName = useCallback((ref: string) => SHOWCASE_TAB_DIRECTORY[ref]?.title ?? ref, []);

  const handleFocusTab = useCallback(
    (tabRef: string) => {
      const label = SHOWCASE_TAB_DIRECTORY[tabRef]?.title ?? tabRef;
      fireAction(`Action fired: focusTab -> "${label} (${tabRef})"`);
    },
    [fireAction],
  );

  const blockHost = useMemo<ChatBlockHost>(
    () => ({
      mentionTabId: SHOWCASE_TAB_ID,
      mentions: {
        binding: mentionBinding,
        open: (key) => {
          try {
            const parsed = JSON.parse(key) as [string, string, string];
            const id = parsed[2] ?? key;
            const title = SHOWCASE_TAB_DIRECTORY[id]?.title ?? id;
            fireAction(`Action fired: showTab -> "${title}"`);
          } catch {
            fireAction(`Action fired: showTab -> "${key}"`);
          }
        },
        renderAvatar: () => <AgentIcon providerId={null} style={{ width: 12, height: 12 }} />,
      },
      choice: {
        binding: choiceStore.binding,
        choose: async (messageId, label) => {
          const accepted = choiceStore.choose(messageId, label);
          if (accepted) fireAction(`Action fired: choice -> "${label}"`);
          return accepted;
        },
      },
      pick: async (value, ctx) => {
        const suffix = ctx?.label ? ` (${ctx.label})` : "";
        fireAction(`Action fired: pick -> "${value}"${suffix}`);
      },
      askAbout: (request) => {
        fireAction(`Action fired: askAbout -> "${request.title}"`);
      },
      inspectMedia: openInspector,
    }),
    [mentionBinding, choiceStore, fireAction, openInspector],
  );

  const jumpToSection = (sectionId: string) => {
    const el = document.getElementById(sectionId);
    if (el && typeof el.scrollIntoView === "function") {
      el.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  };

  const resetChoices = () => {
    choiceStore.reset();
    setChoiceResetKey((v) => v + 1);
    fireAction('Action fired: resetChoices -> "pending choice restored"');
  };

  return (
    <div
      data-testid="chat-showcase"
      data-theme={themeMode}
      data-wallpaper={wallpaperOn ? "on" : "off"}
      className="flex h-screen w-screen flex-col overflow-hidden"
      style={{
        ...themeVars,
        colorScheme: themeMode,
        background: "var(--ct-bg)",
        color: "var(--ct-fg)",
        fontFamily: "var(--ct-font-ui, system-ui)",
        ["--ct-chat-readable-width" as string]: "52rem",
      }}
    >
      <header
        className="z-20 shrink-0 border-b px-4 py-2.5"
        style={{
          borderColor: "var(--ct-border)",
          background: "color-mix(in srgb, var(--ct-surface) 92%, var(--ct-bg))",
          backdropFilter: "blur(8px)",
        }}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-3">
            <a
              href="?prototype=gallery"
              className="inline-flex items-center gap-1 rounded-md border px-2 py-1 text-xs no-underline transition-colors hover:brightness-110"
              style={{ borderColor: "var(--ct-border)", color: "var(--ct-muted-fg)", background: "var(--ct-bg)" }}
            >
              <ArrowLeft size={12} aria-hidden />
              <span>Gallery</span>
            </a>
            <div className="min-w-0">
              <h1 className="m-0 truncate text-sm font-semibold" style={{ color: "var(--ct-fg)" }}>
                Domios Chat Showcase
              </h1>
              <p className="m-0 text-[11px]" style={{ color: "var(--ct-muted-fg)" }}>
                All real MessageBubble variants, auto-collapse, Fullscreen, and MediaInspectorView
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <ShowcasePerfHud messageCount={totalMessageCount} lastCommitMs={lastCommitMs} />

            <div
              role="group"
              aria-label="Theme mode"
              className="inline-flex overflow-hidden rounded-md border"
              style={{ borderColor: "var(--ct-border)" }}
            >
              <button
                type="button"
                data-testid="showcase-theme-dark"
                aria-pressed={themeMode === "dark"}
                onClick={() => setThemeMode("dark")}
                className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium"
                style={{
                  background: themeMode === "dark" ? "var(--ct-bg-selected)" : "transparent",
                  color: themeMode === "dark" ? "var(--ct-accent)" : "var(--ct-muted-fg)",
                }}
              >
                <Moon size={12} aria-hidden />
                <span>Dark</span>
              </button>
              <button
                type="button"
                data-testid="showcase-theme-light"
                aria-pressed={themeMode === "light"}
                onClick={() => setThemeMode("light")}
                className="inline-flex items-center gap-1 border-l px-2.5 py-1 text-xs font-medium"
                style={{
                  borderColor: "var(--ct-border)",
                  background: themeMode === "light" ? "var(--ct-bg-selected)" : "transparent",
                  color: themeMode === "light" ? "var(--ct-accent)" : "var(--ct-muted-fg)",
                }}
              >
                <Sun size={12} aria-hidden />
                <span>Light</span>
              </button>
            </div>

            <button
              type="button"
              data-testid="showcase-wallpaper-toggle"
              aria-pressed={wallpaperOn}
              onClick={() => setWallpaperOn((v) => !v)}
              className="inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-medium"
              style={{
                borderColor: wallpaperOn ? "var(--ct-accent)" : "var(--ct-border)",
                background: wallpaperOn ? "var(--ct-bg-selected)" : "var(--ct-bg)",
                color: wallpaperOn ? "var(--ct-accent)" : "var(--ct-fg)",
              }}
            >
              <ImageIcon size={12} aria-hidden />
              <span>Wallpaper</span>
            </button>

            <button
              type="button"
              data-testid="showcase-streaming-toggle"
              aria-pressed={streamingDemo}
              onClick={() => setStreamingDemo((v) => !v)}
              className="inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-medium"
              style={{
                borderColor: streamingDemo ? "var(--ct-accent)" : "var(--ct-border)",
                background: streamingDemo ? "var(--ct-bg-selected)" : "var(--ct-bg)",
                color: streamingDemo ? "var(--ct-accent)" : "var(--ct-fg)",
              }}
            >
              <Radio size={12} aria-hidden />
              <span>Simulate streaming</span>
            </button>

            <button
              type="button"
              data-testid="showcase-reset-choices"
              onClick={resetChoices}
              className="inline-flex items-center gap-1 rounded-md border px-2 py-1 text-xs"
              style={{ borderColor: "var(--ct-border)", background: "var(--ct-bg)", color: "var(--ct-muted-fg)" }}
              title="Reset pending <ds-choice> card"
            >
              <RotateCcw size={12} aria-hidden />
              <span>Reset choice</span>
            </button>
          </div>
        </div>

        <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
          <nav aria-label="Showcase sections" className="flex flex-wrap items-center gap-1.5">
            {SHOWCASE_SECTIONS.map((sec) => (
              <button
                key={sec.id}
                type="button"
                onClick={() => jumpToSection(sec.id)}
                className="rounded-full border px-2.5 py-0.5 text-[11px] font-medium transition-colors hover:brightness-110"
                style={{
                  borderColor: "var(--ct-border)",
                  background: "var(--ct-bg)",
                  color: "var(--ct-fg)",
                }}
              >
                {sec.shortLabel}
              </button>
            ))}
            {(stressMessages.length > 0 || floodMessages.length > 0) && (
              <button
                type="button"
                onClick={() => jumpToSection("sec-stress")}
                className="rounded-full border px-2.5 py-0.5 text-[11px] font-medium transition-colors hover:brightness-110"
                style={{
                  borderColor: "var(--ct-accent)",
                  background: "var(--ct-bg-selected)",
                  color: "var(--ct-accent)",
                }}
              >
                Stress ({stressMessages.length + floodMessages.length})
              </button>
            )}
          </nav>

          <div
            role="toolbar"
            aria-label="Performance and noise stress controls"
            className="flex flex-wrap items-center gap-1.5"
          >
            <button
              type="button"
              data-testid="showcase-stress-add"
              onClick={appendStressBatch}
              className="inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-medium hover:brightness-110"
              style={{ borderColor: "var(--ct-border)", background: "var(--ct-bg)", color: "var(--ct-fg)" }}
            >
              <Plus size={11} aria-hidden />
              <span>+100 msgs</span>
            </button>

            <button
              type="button"
              data-testid="showcase-stream-burst-toggle"
              aria-pressed={streamBurst}
              onClick={() => setStreamBurst((v) => !v)}
              className="inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-medium hover:brightness-110"
              style={{
                borderColor: streamBurst ? "var(--ct-accent)" : "var(--ct-border)",
                background: streamBurst ? "var(--ct-bg-selected)" : "var(--ct-bg)",
                color: streamBurst ? "var(--ct-accent)" : "var(--ct-fg)",
              }}
            >
              <Zap size={11} aria-hidden />
              <span>Stream burst</span>
            </button>

            <button
              type="button"
              data-testid="showcase-agent-flood"
              onClick={startAgentFlood}
              className="inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-medium hover:brightness-110"
              style={{
                borderColor: floodActive ? "var(--ct-accent)" : "var(--ct-border)",
                background: floodActive ? "var(--ct-bg-selected)" : "var(--ct-bg)",
                color: floodActive ? "var(--ct-accent)" : "var(--ct-fg)",
              }}
            >
              <MessageSquarePlus size={11} aria-hidden />
              <span>{floodActive ? "Flooding…" : "Agent flood (+10)"}</span>
            </button>

            <div
              role="group"
              aria-label="Queue stack size"
              className="inline-flex items-center overflow-hidden rounded-md border text-[11px]"
              style={{ borderColor: "var(--ct-border)", background: "var(--ct-bg)" }}
            >
              <span className="px-2 py-0.5 text-[10px]" style={{ color: "var(--ct-muted-fg)" }}>
                Queue
              </span>
              {([0, 1, 8] as const).map((n) => (
                <button
                  key={n}
                  type="button"
                  data-testid={`showcase-queue-${n}`}
                  aria-pressed={queueCount === n}
                  onClick={() => {
                    setQueueCount(n);
                    fireAction(`Action fired: queueStack -> "${n} queued"`);
                  }}
                  className="border-l px-2 py-0.5 font-mono font-medium"
                  style={{
                    borderColor: "var(--ct-border)",
                    background: queueCount === n ? "var(--ct-bg-selected)" : "transparent",
                    color: queueCount === n ? "var(--ct-accent)" : "var(--ct-fg)",
                  }}
                >
                  {n}
                </button>
              ))}
            </div>

            <button
              type="button"
              data-testid="showcase-stress-reset"
              onClick={resetStressWorkbench}
              className="inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px]"
              style={{ borderColor: "var(--ct-border)", background: "var(--ct-bg)", color: "var(--ct-muted-fg)" }}
            >
              <RotateCcw size={11} aria-hidden />
              <span>Reset</span>
            </button>
          </div>
        </div>

        {toast && (
          <div
            role="status"
            aria-live="polite"
            data-testid="showcase-action-toast"
            className="mt-2 flex items-center justify-between gap-2 rounded-md border px-3 py-1.5 text-xs"
            style={{
              borderColor: "color-mix(in srgb, var(--ct-accent) 45%, var(--ct-border))",
              background: "color-mix(in srgb, var(--ct-accent) 12%, var(--ct-surface))",
              color: "var(--ct-fg)",
            }}
          >
            <span className="inline-flex min-w-0 items-center gap-1.5 truncate font-mono">
              <CheckCircle2 size={13} aria-hidden style={{ color: "var(--ct-accent)" }} className="shrink-0" />
              <span className="truncate">{toast.text}</span>
            </span>
            <button
              type="button"
              aria-label="Dismiss action toast"
              onClick={() => setToast(null)}
              className="shrink-0 rounded p-0.5 hover:brightness-125"
              style={{ color: "var(--ct-muted-fg)" }}
            >
              <X size={13} aria-hidden />
            </button>
          </div>
        )}
      </header>

      <MediaLeaseProvider value={registry.leaseMedia}>
        <LocalArtifactScope tabId={SHOWCASE_TAB_ID}>
          <ChatBlockActivityProvider active>
            <ChatBlockHostProvider value={blockHost}>
              <GuideNavigationProvider
                sections={SHOWCASE_GUIDE_SECTIONS}
                onOpen={(sectionId) => fireAction(`Action fired: guide -> "${sectionId}"`)}
              >
                <ChatHighlightBudgetProvider>
                  <ChatWallpaperContext.Provider value={wallpaperStyle}>
                    <div className="relative flex min-h-0 flex-1 overflow-hidden">
                      <div className="ct-chat-shell relative flex min-h-0 flex-1 flex-col overflow-hidden">
                        <ChatWallpaperBackdrop active={wallpaperOn} />
                        <main
                          ref={surfaceRef}
                          data-testid="tab-session-chat-messages"
                          onScroll={handleSurfaceScroll}
                          className="ct-chat-surface relative z-[1] min-h-0 flex-1 py-4"
                        >
                          <CompactToolRowsProvider surfaceRef={surfaceRef}>
                            {/* 1. User Messages */}
                            <SectionHeader section={SHOWCASE_SECTIONS[0]} />
                            {USER_MESSAGES.map((msg) => (
                              <MessageBubble
                                key={msg.id}
                                message={msg}
                                resolveTabName={resolveTabName}
                                onFocusTab={handleFocusTab}
                              />
                            ))}

                            <div className="ct-chat-message-row mb-2 mt-4">
                              <div className="text-[11px] font-medium uppercase tracking-wider" style={{ color: "var(--ct-muted-fg)" }}>
                                Delivery States (queued · sending · submit_unconfirmed · delivered · failed)
                              </div>
                            </div>
                            {USER_DELIVERY_ITEMS.map((entry) => (
                              <MessageBubble
                                key={entry.id}
                                message={entry.message}
                                resolveTabName={resolveTabName}
                                onFocusTab={handleFocusTab}
                                userFooter={
                                  <div className="mt-1 flex items-center justify-end gap-2">
                                    <span
                                      className="rounded px-1.5 py-0.5 font-mono text-[10px]"
                                      style={{ background: "var(--ct-surface)", color: "var(--ct-muted-fg)", border: "1px solid var(--ct-border)" }}
                                    >
                                      {entry.badge}
                                    </span>
                                    {entry.state === "delivered" ? (
                                      <span
                                        data-testid="showcase-delivery-delivered"
                                        className="inline-flex items-center gap-1 text-[11px]"
                                        style={{ color: "var(--ct-green)" }}
                                      >
                                        <CheckCircle2 size={11} aria-hidden />
                                        <span>Delivered</span>
                                      </span>
                                    ) : (
                                      <ChatDeliveryState
                                        inline
                                        state={entry.state}
                                        error={entry.error}
                                        queuedBehindTurn={entry.state === "queued"}
                                        onRetry={
                                          entry.state === "failed"
                                            ? () => fireAction(`Action fired: deliveryRetry -> "${entry.id}"`)
                                            : undefined
                                        }
                                        onEdit={
                                          entry.state === "uncertain"
                                            ? () => fireAction(`Action fired: deliveryEdit -> "${entry.id}"`)
                                            : undefined
                                        }
                                        onRemove={
                                          entry.state === "failed" || entry.state === "uncertain"
                                            ? () => fireAction(`Action fired: deliveryRemove -> "${entry.id}"`)
                                            : undefined
                                        }
                                      />
                                    )}
                                  </div>
                                }
                              />
                            ))}

                            {/* 2. Inbound & Routed Messages */}
                            <SectionHeader section={SHOWCASE_SECTIONS[1]} />
                            {INBOUND_MESSAGES.map((msg) => (
                              <MessageBubble
                                key={msg.id}
                                message={msg}
                                resolveTabName={resolveTabName}
                                onFocusTab={handleFocusTab}
                                onOriginClick={
                                  msg.fromTab
                                    ? () => handleFocusTab(msg.fromTab!)
                                    : undefined
                                }
                              />
                            ))}

                            {/* 3. Assistant Text Lengths & Auto-Collapse (1100px) */}
                            <SectionHeader section={SHOWCASE_SECTIONS[2]} />
                            <MessageBubble
                              message={ASSISTANT_SHORT_MESSAGE}
                              resolveTabName={resolveTabName}
                              onFocusTab={handleFocusTab}
                            />
                            <MessageBubble
                              message={ASSISTANT_MEDIUM_MESSAGE}
                              resolveTabName={resolveTabName}
                              onFocusTab={handleFocusTab}
                            />
                            <MessageBubble
                              message={longAssistantMessage}
                              streaming={isStreamingActive}
                              resolveTabName={resolveTabName}
                              onFocusTab={handleFocusTab}
                            />

                            {/* 4. Thinking & Tool Cards */}
                            <SectionHeader section={SHOWCASE_SECTIONS[3]} />
                            <MessageBubble message={THINKING_SHORT_MESSAGE} />
                            <MessageBubble message={THINKING_LONG_MESSAGE} />
                            {toolTimeline.map((item) => {
                              const message = item.kind === "message" ? item.message : item.event.message;
                              return (
                                <MessageBubble
                                  key={item.kind === "message" ? `m:${message.id}` : `t:${item.event.id}`}
                                  message={message}
                                  item={item.kind === "tool" ? item : undefined}
                                  resolveTabName={resolveTabName}
                                  onFocusTab={handleFocusTab}
                                />
                              );
                            })}

                            {/* 5. Code & Diagrams */}
                            <SectionHeader section={SHOWCASE_SECTIONS[4]} />
                            <MessageBubble message={CODE_SHORT_MESSAGE} />
                            <MessageBubble message={CODE_LONG_MESSAGE} />
                            <MessageBubble message={MERMAID_MESSAGE} />

                            {/* 6. All <ds-*> Rich Blocks */}
                            <SectionHeader section={SHOWCASE_SECTIONS[5]} />
                            {RICH_BLOCK_MESSAGES.map((msg) => (
                              <MessageBubble
                                key={msg.id === "sc-block-choice-open" ? `${msg.id}:${choiceResetKey}` : msg.id}
                                message={msg}
                                resolveTabName={resolveTabName}
                                onFocusTab={handleFocusTab}
                              />
                            ))}

                            {(stressMessages.length > 0 || floodMessages.length > 0) && (
                              <section data-testid="showcase-stress-stream">
                                <SectionHeader
                                  section={{
                                    id: "sec-stress",
                                    label: "7. Stress & Noise Stream",
                                    shortLabel: "Stress",
                                    description: `${stressMessages.length} stress msgs · ${floodMessages.length} flood inbound cards`,
                                  }}
                                />
                                {stressMessages.map((msg) => (
                                  <MemoStressRow
                                    key={msg.id}
                                    message={msg}
                                    resolveTabName={resolveTabName}
                                    onFocusTab={handleFocusTab}
                                  />
                                ))}
                                {floodMessages.map((msg) => (
                                  <MemoStressRow
                                    key={msg.id}
                                    message={msg}
                                    resolveTabName={resolveTabName}
                                    onFocusTab={handleFocusTab}
                                  />
                                ))}
                              </section>
                            )}

                            <div className="h-16" aria-hidden />
                          </CompactToolRowsProvider>
                        </main>

                        {unseenFloodCount > 0 && (
                          <div className="pointer-events-none absolute bottom-14 right-6 z-20 flex justify-end">
                            <button
                              type="button"
                              data-testid="showcase-jump-bottom"
                              onClick={jumpToBottom}
                              className="pointer-events-auto inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs font-medium shadow-lg transition-transform hover:scale-[1.02]"
                              style={{
                                borderColor: "var(--ct-accent)",
                                background: "var(--ct-surface)",
                                color: "var(--ct-accent)",
                              }}
                            >
                              <ArrowDown size={13} aria-hidden />
                              <span>
                                {unseenFloodCount === 1
                                  ? "1 new message"
                                  : `${unseenFloodCount} new messages`}
                              </span>
                            </button>
                          </div>
                        )}

                        <ShowcaseQueueStack count={queueCount} onAction={fireAction} />
                      </div>

                      {inspectorTarget && (
                        <div
                          data-testid="showcase-inspector-drawer"
                          className="relative z-20 flex h-full w-[min(460px,46vw)] min-w-[300px] shrink-0 flex-col border-l"
                          style={{ borderColor: "var(--ct-border)", background: "var(--ct-surface)" }}
                        >
                          <SidePanelFrame
                            panelRef={inspectorRef}
                            state="open"
                            label={inspectorTarget.label?.trim() || "Inspector"}
                            closeLabel="Close media inspector"
                            onClose={() => setInspectorTarget(null)}
                            contentKey={`inspector:${inspectorTarget.kind}:${inspectorTarget.src ?? inspectorTarget.after ?? ""}`}
                            data-testid="tab-side-panel"
                            data-view="inspector"
                            title={
                              <span className="truncate text-xs font-semibold">
                                Media Inspector · {inspectorTarget.kind}
                              </span>
                            }
                          >
                            <MediaInspectorView
                              tabId={SHOWCASE_TAB_ID}
                              target={inspectorTarget}
                              onBack={() => setInspectorTarget(null)}
                            />
                          </SidePanelFrame>
                        </div>
                      )}
                    </div>
                  </ChatWallpaperContext.Provider>
                </ChatHighlightBudgetProvider>
              </GuideNavigationProvider>
            </ChatBlockHostProvider>
          </ChatBlockActivityProvider>
        </LocalArtifactScope>
      </MediaLeaseProvider>
    </div>
  );
}
