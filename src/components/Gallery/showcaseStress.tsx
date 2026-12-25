// i18n-ignore-file: dev-only component gallery stress harness
import { memo, useEffect, useRef, useState } from "react";
import { Activity, ChevronDown, ChevronUp, Layers } from "lucide-react";
import type { NormalizedChatMessage } from "@codeterm/chat-core";
import { MessageBubble } from "@codeterm/chat-ui";
import { ChatDeliveryState } from "../Terminal/ChatDeliveryState";

export type QueueStackCount = 0 | 1 | 8;

const STRESS_LONG_PARAGRAPH =
  "Scroll smoothness and frame pacing under heavy transcripts depend on keeping React reconciliation isolated to the actively changing row, avoiding synchronous layout reads inside scroll listeners, and bounding long assistant turns at 1100px with a composited gradient fade mask.";

function makeLongStressBody(index: number): string {
  const sections = Array.from(
    { length: 7 },
    (_, s) =>
      `#### Stress Turn #${index} · Stage ${s + 1}\n\n${STRESS_LONG_PARAGRAPH}\n\n- Metric batch \`b_${index}_${s + 1}\`: median commit \`4.2ms\`, p95 \`9.8ms\`, layout shifts \`0\`.\n- Verified transparent fade mask over textured wallpaper and dark/light token contrast.\n`,
  );
  return `### Long Stress Response #${index} (>1100px Auto-Collapse)\n\n${sections.join("\n")}`;
}

const FLOOD_PEERS = [
  { label: "Elgar", tab: "4c25e56b", model: "Claude Opus 4.6" },
  { label: "Iris", tab: "tab-iris", model: "GPT-5.2 Codex" },
  { label: "V24-Media", tab: "8a19f02c", model: "Gemini 2.5 Pro" },
  { label: "Curator", tab: "tab-cur1", model: "Claude Sonnet 4.6" },
  { label: "Sentinel", tab: "tab-sen2", model: "Gemini 2.5 Flash" },
] as const;

const FLOOD_NOTES = [
  "Finished visual verification on dark theme; checking wallpaper contrast next.",
  "Media lease cache hit ratio at 100% across all 10 offline Blob fixtures.",
  "3D viewport suspended cleanly after opening side inspector drawer.",
  "Scroll anchor preserved after collapsing 1100px response mid-transcript.",
  "Single-active-playback paused Voice Audition A when Audition B started.",
  "Compare wipe slider responded cleanly to keyboard ArrowLeft / ArrowRight.",
  "Canvas pan/zoom frame budget held steady under 16.6ms.",
  "Tool run grouping folded 5 consecutive Read calls into one compact row.",
  "Delivery retry and edit callbacks surfaced cleanly in the action toast.",
  "Flood batch complete — ready for jump-to-bottom check.",
] as const;

export function makeFloodInboundMessage(seq: number): NormalizedChatMessage {
  const peer = FLOOD_PEERS[seq % FLOOD_PEERS.length];
  const note = FLOOD_NOTES[seq % FLOOD_NOTES.length];
  return {
    id: `sc-flood-${seq}`,
    type: "user",
    timestamp: new Date(Date.UTC(2026, 10, 29, 15, 0, seq)).toISOString(),
    inboundKind: "tab",
    fromLabel: peer.label,
    fromTab: peer.tab,
    fromModel: peer.model,
    content: `[Flood #${seq + 1}] ${note}`,
  };
}

export function generateStressMessages(startIndex: number, count = 100): NormalizedChatMessage[] {
  const out: NormalizedChatMessage[] = [];
  for (let i = 0; i < count; i += 1) {
    const n = startIndex + i + 1;
    const timestamp = new Date(Date.UTC(2026, 10, 29, 14, 30, i)).toISOString();
    const kind = i % 8;
    if (kind === 0) {
      out.push({
        id: `sc-stress-u-${n}`,
        type: "user",
        timestamp,
        content: `Stress prompt #${n}: verify scroll velocity and frame stability across mixed cards.`,
      });
    } else if (kind === 1) {
      out.push({
        id: `sc-stress-a-short-${n}`,
        type: "assistant",
        timestamp,
        content: `Short stress reply #${n}: frame budget healthy, zero dropped frames.`,
      });
    } else if (kind === 2) {
      out.push({
        id: `sc-stress-a-med-${n}`,
        type: "assistant",
        timestamp,
        content: `**Medium response #${n}**\n\n- Checked \`CollapsibleMessageBody\` height measurement\n- Confirmed memoized rows skip redundant work during rapid streaming\n- Verified \`--ct-border\` and \`--ct-surface\` contrast`,
      });
    } else if (kind === 3) {
      out.push({
        id: `sc-stress-a-long-${n}`,
        type: "assistant",
        timestamp,
        content: makeLongStressBody(n),
      });
    } else if (kind === 4) {
      out.push({
        id: `sc-stress-code-${n}`,
        type: "assistant",
        timestamp,
        content: `Code sample #${n}:\n\n\`\`\`typescript\nexport function ringAverage(samples: Float64Array, filled: number): number {\n  if (filled <= 0) return 0;\n  let sum = 0;\n  for (let i = 0; i < filled; i += 1) sum += samples[i];\n  return sum / filled;\n}\n\`\`\``,
      });
    } else if (kind === 5) {
      out.push({
        id: `sc-stress-think-${n}`,
        type: "thinking",
        timestamp,
        content: `Reasoning pass #${n}: checking scroll containment, overscroll chaining, and intersection observer cleanup for large transcript windows.`,
      });
    } else if (kind === 6) {
      out.push({
        id: `sc-stress-tool-${n}`,
        sourceSessionId: `stress-tools-${n}`,
        type: "tool_call",
        timestamp,
        content: `git diff --stat HEAD~${(n % 5) + 1}`,
        toolId: `sc-stress-cmd-${n}`,
        toolName: "Bash",
        toolKind: "command",
        toolSummary: `git diff --stat HEAD~${(n % 5) + 1}`,
        toolDetail: `git diff --stat HEAD~${(n % 5) + 1}`,
        toolInput: { command: `git diff --stat HEAD~${(n % 5) + 1}` },
        toolResult: ` src/components/Gallery/ChatShowcase.tsx | 42 ++++++++++++++++++++\n 1 file changed, 42 insertions(+)`,
        toolError: false,
        toolExitCode: 0,
        toolDurationMs: 48 + (n % 70),
      });
    } else {
      const peer = FLOOD_PEERS[n % FLOOD_PEERS.length];
      out.push({
        id: `sc-stress-in-${n}`,
        type: "user",
        timestamp,
        inboundKind: "tab",
        fromLabel: peer.label,
        fromTab: peer.tab,
        fromModel: peer.model,
        content: `Inbound sync #${n} from **${peer.label}**: lane checks green, zero warnings reported.`,
      });
    }
  }
  return out;
}

export const STREAM_BURST_TOKENS: readonly string[] = [
  "\n\n### 8. Live 30ms Token Burst Telemetry\n\n",
  "Streaming ",
  "rapid ",
  "token ",
  "chunks ",
  "every ",
  "`30ms` ",
  "directly ",
  "into ",
  "the ",
  "`>1100px` ",
  "collapsible ",
  "assistant ",
  "message. ",
  "Notice ",
  "that ",
  "`CollapsibleMessageBody` ",
  "keeps ",
  "the ",
  "preview ",
  "capped ",
  "at ",
  "**1100px** ",
  "while ",
  "the ",
  "`Generating…` ",
  "dots ",
  "and ",
  "live ",
  "character ",
  "counter ",
  "tick ",
  "smoothly ",
  "without ",
  "re-rendering ",
  "older ",
  "rows.\n\n",
  "- ",
  "`raf_ring_size`: ",
  "`60` ",
  "frames\n",
  "- ",
  "`hud_flush_ms`: ",
  "`250ms` ",
  "(non-intrusive)\n",
  "- ",
  "`scroll_jank`: ",
  "`0` ",
  "layout ",
  "thrash ",
  "events\n",
  "- ",
  "`wallpaper_fade`: ",
  "composited ",
  "mask ",
  "verified\n\n",
  "Continuing ",
  "burst ",
  "window ",
  "so ",
  "you ",
  "can ",
  "scroll ",
  "freely ",
  "while ",
  "tokens ",
  "arrive ",
  "at ",
  "~33 ",
  "updates/sec ",
  "across ",
  "both ",
  "Dark ",
  "and ",
  "Light ",
  "themes… ",
];

const QUEUED_MESSAGES: readonly { id: string; sender: string; text: string }[] = [
  { id: "q-1", sender: "You", text: "Run the visual golden comparison after the wallpaper toggle pass." },
  { id: "q-2", sender: "Elgar", text: "Queued follow-up: confirm MediaInspectorView closes cleanly on Escape." },
  { id: "q-3", sender: "You", text: "Capture dark + light contrast screenshots of the 1100px collapse bar." },
  { id: "q-4", sender: "Iris", text: "Verify <ds-audio> pauses the active track when starting Voice Audition B." },
  { id: "q-5", sender: "You", text: "Check <ds-model3d> NLA clip switching between Spin_Idle and Bounce_Pulse." },
  { id: "q-6", sender: "V24-Media", text: "Confirm Canvas pan/zoom keeps live HTML frames within the 4-frame budget." },
  { id: "q-7", sender: "Curator", text: "Audit accessibility labels across FullscreenOverlay and Compare slider." },
  { id: "q-8", sender: "You", text: "Latest queued: ship the chat showcase once Andrey signs off on FPS." },
];

export const MemoStressRow = memo(function MemoStressRow({
  message,
  resolveTabName,
  onFocusTab,
}: {
  message: NormalizedChatMessage;
  resolveTabName: (ref: string) => string;
  onFocusTab: (ref: string) => void;
}) {
  return (
    <MessageBubble
      message={message}
      resolveTabName={resolveTabName}
      onFocusTab={onFocusTab}
      onOriginClick={message.fromTab ? () => onFocusTab(message.fromTab!) : undefined}
    />
  );
});

export function ShowcasePerfHud({
  messageCount,
  lastCommitMs,
}: {
  messageCount: number;
  lastCommitMs: number;
}) {
  const [metrics, setMetrics] = useState<{ fps: number; frameMs: number }>({ fps: 60, frameMs: 16.7 });
  const ringRef = useRef<Float64Array>(new Float64Array(60));
  const headRef = useRef(0);
  const filledRef = useRef(0);
  const lastFrameRef = useRef<number | null>(null);
  const lastFlushRef = useRef(0);

  useEffect(() => {
    if (typeof requestAnimationFrame !== "function") return;
    let rafId = 0;
    let alive = true;
    const tick = (now: number) => {
      if (!alive) return;
      const prev = lastFrameRef.current;
      lastFrameRef.current = now;
      if (prev !== null) {
        const dt = now - prev;
        if (dt > 0 && dt < 2000) {
          ringRef.current[headRef.current] = dt;
          headRef.current = (headRef.current + 1) % ringRef.current.length;
          if (filledRef.current < ringRef.current.length) filledRef.current += 1;
        }
        if (now - lastFlushRef.current >= 250 && filledRef.current > 0) {
          lastFlushRef.current = now;
          let sum = 0;
          for (let i = 0; i < filledRef.current; i += 1) sum += ringRef.current[i];
          const avgDt = sum / filledRef.current;
          const fps = avgDt > 0 ? Math.min(240, Math.round(1000 / avgDt)) : 60;
          setMetrics({ fps, frameMs: Number(dt.toFixed(1)) });
        }
      }
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
    return () => {
      alive = false;
      cancelAnimationFrame(rafId);
    };
  }, []);

  const displayedMs = lastCommitMs > 0 ? lastCommitMs : metrics.frameMs;
  const fpsTone =
    metrics.fps >= 50 ? "var(--ct-green)" : metrics.fps >= 30 ? "var(--ct-yellow)" : "var(--ct-red)";

  return (
    <div
      data-testid="showcase-perf-hud"
      role="status"
      aria-label="Live performance HUD"
      className="inline-flex items-center gap-2 rounded-md border px-2.5 py-1 font-mono text-[11px] tabular-nums"
      style={{
        borderColor: "var(--ct-border)",
        background: "var(--ct-bg)",
        color: "var(--ct-muted-fg)",
      }}
    >
      <Activity size={12} aria-hidden style={{ color: fpsTone }} />
      <span data-testid="showcase-perf-fps" style={{ color: fpsTone, fontWeight: 600 }}>
        {metrics.fps} FPS
      </span>
      <span aria-hidden style={{ opacity: 0.35 }}>|</span>
      <span data-testid="showcase-perf-ms" title="Last frame / commit duration">
        {displayedMs.toFixed(1)} ms
      </span>
      <span aria-hidden style={{ opacity: 0.35 }}>|</span>
      <span data-testid="showcase-perf-msgs" style={{ color: "var(--ct-fg)" }}>
        {messageCount} msgs
      </span>
    </div>
  );
}

export function ShowcaseQueueStack({
  count,
  onAction,
}: {
  count: QueueStackCount;
  onAction: (text: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);

  useEffect(() => {
    if (count <= 1) setExpanded(false);
  }, [count]);

  if (count === 0) return null;
  const items = QUEUED_MESSAGES.slice(0, count);
  const latest = items[items.length - 1];

  if (count === 1) {
    return (
      <div
        data-testid="showcase-queue-stack"
        data-queue-count="1"
        className="z-10 shrink-0 border-t px-4 py-2"
        style={{
          borderColor: "var(--ct-border)",
          background: "color-mix(in srgb, var(--ct-surface) 94%, var(--ct-bg))",
          backdropFilter: "blur(8px)",
        }}
      >
        <div className="mx-auto flex max-w-[52rem] items-center justify-between gap-3 text-xs">
          <div className="flex min-w-0 items-center gap-2">
            <Layers size={13} aria-hidden style={{ color: "var(--ct-accent)" }} className="shrink-0" />
            <span className="truncate" style={{ color: "var(--ct-fg)" }}>{latest.text}</span>
          </div>
          <ChatDeliveryState
            inline
            state="queued"
            queuedBehindTurn
            onRemove={() => onAction(`Action fired: queueRemove -> "${latest.id}"`)}
          />
        </div>
      </div>
    );
  }

  return (
    <div
      data-testid="showcase-queue-stack"
      data-queue-count={String(count)}
      className="z-10 shrink-0 border-t px-4 py-2"
      style={{
        borderColor: "var(--ct-border)",
        background: "color-mix(in srgb, var(--ct-surface) 95%, var(--ct-bg))",
        backdropFilter: "blur(8px)",
      }}
    >
      <div className="mx-auto max-w-[52rem]">
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <Layers size={13} aria-hidden style={{ color: "var(--ct-accent)" }} className="shrink-0" />
            <span className="shrink-0 font-semibold" style={{ color: "var(--ct-fg)" }}>
              {items.length} messages queued
            </span>
            <span aria-hidden style={{ color: "var(--ct-muted-fg)", opacity: 0.5 }}>·</span>
            <button
              type="button"
              data-testid="showcase-queue-toggle"
              aria-expanded={expanded}
              onClick={() => setExpanded((v) => !v)}
              className="inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium hover:brightness-110"
              style={{
                color: "var(--ct-accent)",
                background: "color-mix(in srgb, var(--ct-accent) 12%, transparent)",
              }}
            >
              <span>{expanded ? "Hide" : "Show all"}</span>
              {expanded ? <ChevronDown size={12} aria-hidden /> : <ChevronUp size={12} aria-hidden />}
            </button>
            {!expanded && (
              <span className="min-w-0 flex-1 truncate text-[11px]" style={{ color: "var(--ct-muted-fg)" }}>
                Latest ({latest.sender}): {latest.text}
              </span>
            )}
          </div>
          <ChatDeliveryState inline state="queued" queuedBehindTurn />
        </div>

        {expanded && (
          <ul
            data-testid="showcase-queue-list"
            className="m-0 mt-2 flex max-h-48 list-none flex-col gap-1 overflow-y-auto p-0"
          >
            {items.map((item, idx) => (
              <li
                key={item.id}
                className="flex items-center justify-between gap-2 rounded-md border px-2.5 py-1.5 text-xs"
                style={{ borderColor: "var(--ct-border)", background: "var(--ct-bg)" }}
              >
                <span className="min-w-0 flex-1 truncate">
                  <span className="mr-1.5 font-mono text-[10px]" style={{ color: "var(--ct-muted-fg)" }}>
                    #{idx + 1} · {item.sender}
                  </span>
                  <span style={{ color: "var(--ct-fg)" }}>{item.text}</span>
                </span>
                <button
                  type="button"
                  onClick={() => onAction(`Action fired: queueInspect -> "${item.id}"`)}
                  className="shrink-0 rounded border px-1.5 py-0.5 text-[10px]"
                  style={{ borderColor: "var(--ct-border)", color: "var(--ct-muted-fg)" }}
                >
                  Inspect
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
