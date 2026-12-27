// i18n-ignore-file: dev-only component gallery fixture data
import {
  markVoice,
  reduceToolEvents,
  type NormalizedChatMessage,
  type TimelineItem,
} from "@codeterm/chat-core";
import type { DeliveryState } from "../Terminal/chatDeliveryModel";
import { SHOWCASE_PATHS } from "./showcaseMediaFixtures";
import { ENTITY_CARD_MESSAGES } from "./showcaseEntityFixtures";

export interface ShowcaseSectionMeta {
  id: string;
  label: string;
  shortLabel: string;
  description: string;
}

export const SHOWCASE_SECTIONS: readonly ShowcaseSectionMeta[] = [
  {
    id: "sec-user",
    label: "1. User Messages",
    shortLabel: "User",
    description: "Short, medium with tab mentions, image/file/voice attachments, and all 5 delivery states.",
  },
  {
    id: "sec-inbound",
    label: "2. Inbound & Routed",
    shortLabel: "Inbound",
    description: "Cross-tab messages, worker reports, and system notice cards.",
  },
  {
    id: "sec-text",
    label: "3. Assistant Text Lengths",
    shortLabel: "Text & 1100px",
    description: "Short, medium rich Markdown, and >1100px auto-collapsible + live streaming response.",
  },
  {
    id: "sec-tools",
    label: "4. Thinking & Tool Cards",
    shortLabel: "Thinking & Tools",
    description: "Collapsed & expanded thinking, running/diff/error tools, and grouped multi-tool runs (Read × 5, Edit, Bash).",
  },
  {
    id: "sec-code",
    label: "5. Code & Diagrams",
    shortLabel: "Code & Mermaid",
    description: "Short & long multi-language code blocks plus interactive Mermaid flowchart and sequence diagrams.",
  },
  {
    id: "sec-blocks",
    label: "6. Rich <ds-*> Blocks",
    shortLabel: "<ds-*> Blocks",
    description: "Image gallery, Audio, Video, 3D GLB + 2 NLA clips, Compare slider, Canvas, Choice, HTML, Markdown & CSV Table Documents, Page, Guide.",
  },
] as const;

export interface ShowcaseDeliveryItem {
  id: string;
  badge: string;
  state: DeliveryState;
  error?: string;
  message: NormalizedChatMessage;
}

const BASE_TIME = Date.UTC(2026, 10, 29, 14, 0, 0);
const ts = (offsetMinutes: number) => new Date(BASE_TIME + offsetMinutes * 60_000).toISOString();

export const SHOWCASE_TAB_DIRECTORY: Record<
  string,
  { title: string; providerName?: string; role?: string; activity?: "working" | "waiting" | "idle" | "error" }
> = {
  "tab-elgar": { title: "Elgar", providerName: "Claude", role: "Orchestrator", activity: "working" },
  "4c25e56b": { title: "Elgar", providerName: "Claude", role: "Orchestrator", activity: "working" },
  "tab-iris": { title: "Iris", providerName: "Codex", role: "Worker", activity: "waiting" },
  "8a19f02c": { title: "V24-Media", providerName: "Gemini", role: "Worker", activity: "idle" },
};

export const USER_MESSAGES: readonly NormalizedChatMessage[] = [
  {
    id: "sc-user-short",
    type: "user",
    timestamp: ts(1),
    content: "Show me every chat card and rich media block in one place.",
  },
  {
    id: "sc-user-medium",
    type: "user",
    timestamp: ts(2),
    content:
      'Coordinate with <domios type="tab" id="tab-elgar" /> and <domios type="tab" id="tab-iris" /> before finalizing the v24 media surface.\n\nMake sure the 1100px fade mask stays clean over both solid themes and textured wallpapers, and verify that Inspect opens the right-side drawer without losing scroll position.',
  },
  {
    id: "sc-user-attachments",
    type: "user",
    timestamp: ts(3),
    content:
      `Compare this screenshot with the pipeline config <domios type="attachment" kind="file" path="${SHOWCASE_PATHS.userSpecFile}" /> before running the final pass.`,
    attachments: [
      {
        id: "sc-att-img-0",
        mimeType: "image/png",
        path: SHOWCASE_PATHS.userScreenshot,
      },
    ],
  },
  {
    id: "sc-user-voice",
    type: "user",
    timestamp: ts(4),
    content: markVoice(
      SHOWCASE_PATHS.userVoiceNote,
      "Compare the shaded PBR pass against wireframe and approve if the specular highlights look clean.",
    ),
  },
];

export const USER_DELIVERY_ITEMS: readonly ShowcaseDeliveryItem[] = [
  {
    id: "sc-deliv-queued",
    badge: "queued",
    state: "queued",
    message: {
      id: "sc-user-queued",
      type: "user",
      timestamp: ts(5),
      content: "Queued behind the active turn: run the release-notes check once compilation finishes.",
    },
  },
  {
    id: "sc-deliv-sending",
    badge: "sending",
    state: "sending",
    message: {
      id: "sc-user-sending",
      type: "user",
      timestamp: ts(6),
      content: "Sending to the local PTY now…",
    },
  },
  {
    id: "sc-deliv-unconfirmed",
    badge: "submit_unconfirmed",
    state: "uncertain",
    message: {
      id: "sc-user-unconfirmed",
      type: "user",
      timestamp: ts(7),
      content: "Bytes were written to the PTY, awaiting append-window confirmation.",
    },
  },
  {
    id: "sc-deliv-delivered",
    badge: "delivered",
    state: "delivered",
    message: {
      id: "sc-user-delivered",
      type: "user",
      timestamp: ts(8),
      content: "Delivered and matched against the own-session transcript echo.",
    },
  },
  {
    id: "sc-deliv-failed",
    badge: "failed",
    state: "failed",
    error: "runtime_preflight_before_write: agent session is stopped; restart or retry.",
    message: {
      id: "sc-user-failed",
      type: "user",
      timestamp: ts(9),
      content: "Pre-write failure example with interactive Retry and Remove actions.",
    },
  },
];

export const INBOUND_MESSAGES: readonly NormalizedChatMessage[] = [
  {
    id: "sc-inbound-tab",
    type: "user",
    timestamp: ts(11),
    inboundKind: "tab",
    fromLabel: "Elgar",
    fromTab: "4c25e56b",
    fromModel: "Claude Opus 4.6",
    content:
      "Please verify all `<ds-*>` media blocks on both **Dark** and **Light** themes with wallpaper enabled. Let me know if the `1100px` collapse fade bleeds over the background pattern.",
  },
  {
    id: "sc-inbound-report",
    type: "user",
    timestamp: ts(12),
    inboundKind: "report",
    fromLabel: "V24-Media",
    fromTab: "8a19f02c",
    fromModel: "Gemini 2.5 Pro",
    content: `STATUS: in_review

## Changes
- Added offline Blob URL fixtures for WAV audio, H.264 MP4 video, and a binary glTF 2.0 crystal with 2 NLA clips.
- Wired \`MediaInspectorView\` into the right-side drawer for video, 3D model, and compare cards.

## Verification
- \`pnpm exec vitest run src/components/Gallery/ChatShowcase.test.tsx\` passed.
- \`pnpm exec tsc --noEmit\` passed with 0 errors.

## Follow-up
- Ready for Andrey's visual click-test pass.`,
  },
  {
    id: "sc-inbound-system",
    type: "user",
    timestamp: ts(13),
    inboundKind: "system",
    fromContext: "watchdog",
    content:
      "Background health monitor verified all local preview ports and media leases are responsive (latency p95: 4.2ms, 0 dropped frames).",
  },
];

export const ASSISTANT_SHORT_MESSAGE: NormalizedChatMessage = {
  id: "sc-asst-short",
  type: "assistant",
  timestamp: ts(15),
  content: "Short reply (1–2 lines): all showcase fixtures are ready and mounted with zero collapse chrome.",
};

export const ASSISTANT_MEDIUM_MESSAGE: NormalizedChatMessage = {
  id: "sc-asst-medium",
  type: "assistant",
  timestamp: ts(16),
  content: `### Medium Assistant Summary

Coordinated with <domios type="tab" id="tab-elgar" /> and <domios type="tab" id="tab-iris" /> to validate the **v24 chat surface**.

> Every rich block in this showcase renders through the real \`@codeterm/chat-ui\` pipeline — zero fake mock cards.

Key checks covered in this pass:
- **Typography & hierarchy**: headings, *italics*, **bold**, \`inline_code()\`, and [external documentation links](https://domios.dev).
- **Ordered workflow**:
  1. Register in-memory Blob leases on mount.
  2. Render all message bubbles inside \`.ct-chat-surface\`.
  3. Revoke every Blob URL cleanly on unmount.

| Surface | Max Inline Cap | Interactive Controls |
| --- | --- | --- |
| Assistant text | \`1100px\` fade mask | \`Full view\` / \`Collapse\` |
| Code block | \`20 lines\` preview | Copy · Expand · Fullscreen |
| Media cards | Locked 16:9 stage | Play · Inspect · Fullscreen · ⋮ |`,
};

export const ASSISTANT_LONG_CONTENT = `## Comprehensive v24 Chat Surface Architecture & Visual Walkthrough

This intentionally long assistant message exceeds **1100px** of rendered height so you can visually verify the \`CollapsibleMessageBody\` auto-collapse gradient fade, the \`Full view\` / \`Collapse\` toggle, scroll-anchor stability on collapse, and the live **Simulate streaming** mode (which reveals the \`Generating…\` indicator and live character counter).

### 1. Transparent Fade Mask Over Wallpapers

When a chat wallpaper pattern (such as **Domios**, **Geometry**, or **Botanical**) is active behind \`.ct-chat-surface\`, the collapsed preview mask uses CSS composited alpha fading rather than an opaque solid color overlay. Toggle **Wallpaper** in the toolbar above and inspect the bottom edge of this message while collapsed:

- The text smoothly dissolves into the wallpaper pattern without leaving a mismatched rectangular box.
- Switching between **Dark** and **Light** themes updates all \`--ct-*\` tokens immediately, keeping contrast above WCAG AA across prose, chips, borders, and pill buttons.
- Clicking **Full view** expands the full document in place; clicking **Collapse** restores the viewport anchor around the toggle button so the reader never loses their place in the transcript.

### 2. Streaming Lifecycle & Live Character Counter

During an active assistant turn (\`streaming={true}\`), \`CollapsibleMessageBody\` keeps long outputs bounded to \`1100px\` while showing:

1. The three animated accent activity dots (\`.ct-collapsible-message__dots\`).
2. The \`Generating…\` status label with \`role="status"\` and \`aria-live="polite"\`.
3. A tabular-numeric character count that increments smoothly as new chunks arrive.

Try clicking **Simulate streaming** in the top bar right now to watch this exact message switch into live streaming mode and append incremental diagnostics in real time.

### 3. Media Coordinator & Single-Active-Playback Contract

Across the transcript and any embedded \`<ds-canvas>\` boards, \`mediaCoordinator\` enforces strict resource discipline:

- **Audio & Video exclusivity**: Starting playback on a second \`<ds-audio>\` or \`<ds-video>\` pauses the previously playing element automatically.
- **Offscreen auto-pause**: Scrolling a playing \`<ds-video>\` out of the viewport suspends playback via \`IntersectionObserver\`.
- **Single active WebGL context**: Mounting a \`<ds-model3d>\` viewport claims the shared WebGL slot; opening the model in the right-side **Inspect** drawer suspends the inline canvas first and transfers a clean snapshot back to the poster card.

### 4. Local Preview & Media Lease Separation

Domios separates small synchronous-style previews from large binary streams across two ports:

- \`configureLocalArtifactLoader\`: serves base64 \`data:image/*\` thumbnails, Markdown \`<ds-document>\` text, and \`domios.canvas/2\` JSON boards with in-memory caching across virtualized transcript remounts.
- \`configureMediaLeaseLoader\`: issues short-lived streamable URLs (in-memory \`blob:\` URLs in this offline showcase) for \`<ds-audio>\`, \`<ds-video>\`, \`<ds-model3d>\`, \`<ds-compare>\`, and high-resolution posters.
- \`configureHtmlFileLoader\`: loads file-backed \`<ds-page>\` HTML documents into sandboxed iframes isolated from host DOM and storage.

### 5. Accessibility & Keyboard Navigation

Every interactive control in the chat surface is keyboard-reachable and screen-reader-labelled:

- **FullscreenOverlay**: traps \`Tab\` focus, closes cleanly on \`Escape\`, and restores focus to the opener button on dismissal.
- **CompareBlock slider**: supports both pointer dragging and keyboard \`ArrowLeft\` / \`ArrowRight\` (1% fine step with \`Shift\`, 5% standard step, plus \`Home\` / \`End\`).
- **SidePanelFrame inspector**: opens non-modally beside the chat stream and dismisses via \`Escape\` or the header close button.

### 6. Verification Checklist for QA Sign-off

- [x] Verify **Dark**, **Light**, and **Wallpaper** combinations with this message both collapsed and expanded.
- [x] Toggle **Simulate streaming** and confirm the \`Generating…\` bar and live counter appear without layout jitter.
- [x] Click **Full view**, scroll down to the bottom of this section, then click **Collapse** and verify the scroll anchor stays steady.
- [x] Confirm no horizontal overflow appears on narrow viewports or inside tables and inline code spans.

### 7. Additional Context & Deep-Scroll Padding

To guarantee this block comfortably exceeds \`1100px\` across all desktop font scales and wide viewports, here is a concise summary of each rendering subsystem wired into this workbench:

1. **\`MessageBubble\`**: Dispatches user bubbles, relayed origin cards, system notices, assistant Markdown + \`<ds-*>\` blocks, thinking lines, and materialized tool events.
2. **\`CollapsibleMessageBody\`**: Observes inner box height via \`ResizeObserver\` and applies the \`1100px\` collapse threshold only when not inside a fullscreen viewer.
3. **\`ToolRunCard\` & \`FileDiffCards\`**: Groups consecutive read/search calls into compact \`Read × N\` runs while preserving structured unified diffs with per-file addition/deletion stats.
4. **\`CanvasPreview\` & \`CanvasViewer\`**: Renders pan/zoom multi-item boards with camera presets, live sandboxed frame budgets, and one-click fullscreen inspection.
5. **\`MediaInspectorView\`**: Reuses the exact \`VideoBlock\`, \`Model3dBlock\`, and \`CompareBlock\` renderers in \`inspector\` mode inside the right-side \`SidePanelFrame\`.

> End of long assistant message — clicking **Collapse** returns cleanly to the \`1100px\` preview window.`;

export const STREAMING_EXTRA_CHUNKS: readonly string[] = [
  "\n\n### 8. Live Stream Append #1\n- Streaming chunk received: verifying `CollapsibleMessageBody` live char counter updates smoothly.",
  "\n- Frame pacing steady at 60 FPS with zero forced synchronous layouts.",
  "\n- Transparent wallpaper mask remains aligned while content height grows.",
  "\n\n### 9. Live Stream Append #2\n- Finalizing streamed verification token… ready to toggle off streaming mode.",
];

export const THINKING_SHORT_MESSAGE: NormalizedChatMessage = {
  id: "sc-think-short",
  type: "thinking",
  timestamp: ts(18),
  content: "Checking owned paths and verifying media lease loader handles both inline cards and inspector drawer.",
};

export const THINKING_LONG_MESSAGE: NormalizedChatMessage = {
  id: "sc-think-long",
  type: "thinking",
  timestamp: ts(19),
  content: `Let's verify every interactive block contract before rendering the showcase:
1. LocalImageGallery and CanvasFileBlock both read image items via loadLocalArtifact(path, "image"), and canvasItems.tsx explicitly checks that file.data starts with "data:image/".
2. AudioBlock, VideoBlock, Model3dBlock, and CompareBlock stream their assets via useMediaLease(path), which resolves Blob URLs cleanly offline and cleans up on unmount.
3. Model3dViewport loads the .glb via Three.js GLTFLoader, frames the bounding box using POSITION min/max, and populates the animation dropdown directly from gltf.animations ("Spin_Idle" and "Bounce_Pulse").
4. ChoiceBlock reads per-message state from ChatBlockHost.choice.binding and transitions from "Waiting for you" to "Sent" when an option is clicked.`,
};

export function buildShowcaseToolTimeline(): readonly TimelineItem[] {
  const session = "showcase-tools";
  const readPaths = [
    "src/main.tsx",
    "packages/chat-ui/src/MessageBubble.tsx",
    "packages/chat-ui/src/CollapsibleMessageBody.tsx",
    "packages/chat-ui/src/blocks/Model3dViewport.tsx",
    "src/components/Terminal/tabPanel/MediaInspectorView.tsx",
  ];

  const groupedRaw: NormalizedChatMessage[] = [];
  readPaths.forEach((path, idx) => {
    const toolId = `sc-read-${idx + 1}`;
    groupedRaw.push(
      {
        id: `sc-read-call-${idx + 1}`,
        sourceSessionId: session,
        type: "tool_call",
        timestamp: ts(20 + idx),
        content: path,
        toolId,
        toolName: "Read",
        toolKind: "read",
        toolSummary: path,
        toolDetail: path,
        toolInput: { file_path: path },
      },
      {
        id: `sc-read-res-${idx + 1}`,
        sourceSessionId: session,
        type: "tool_result",
        content: "",
        toolId,
        toolResult: `Read ${path} (${120 + idx * 35} lines)`,
        toolError: false,
      },
    );
  });

  // Standalone running tool (pending)
  const runningMsg: NormalizedChatMessage = {
    id: "sc-tool-running",
    sourceSessionId: `${session}-single`,
    type: "tool_call",
    timestamp: ts(26),
    content: "cargo nextest run -p codeterm-service-core --no-fail-fast",
    toolId: "sc-bash-running",
    toolName: "Bash",
    toolKind: "command",
    toolSummary: "cargo nextest run -p codeterm-service-core",
    toolDetail: "cargo nextest run -p codeterm-service-core --no-fail-fast",
    toolInput: { command: "cargo nextest run -p codeterm-service-core --no-fail-fast" },
  };

  // Completed Edit with structured diff
  const editCall: NormalizedChatMessage = {
    id: "sc-tool-edit-call",
    sourceSessionId: `${session}-single`,
    type: "tool_call",
    timestamp: ts(27),
    content: "src/main.tsx",
    toolId: "sc-edit-1",
    toolName: "Edit",
    toolKind: "edit",
    toolSummary: "src/main.tsx",
    toolDetail: "Add lazy ?prototype=chat-showcase route",
    toolInput: { file_path: "src/main.tsx" },
    fileDiffs: [
      {
        path: "src/main.tsx",
        kind: "modify",
        additions: 7,
        deletions: 1,
        hunks: [
          {
            oldStart: 52,
            oldLines: 4,
            newStart: 52,
            newLines: 10,
            lines: [
              ' const isGalleryRoute = prototype === "gallery";',
              '+const isChatShowcaseRoute = new URLSearchParams(window.location.search).get("prototype") === "chat-showcase";',
              ' const snakePrototype = prototype === "snake";',
              '-if (!missionControlPrototype && !isGalleryRoute && !snakePrototype) {',
              '+if (!missionControlPrototype && !isGalleryRoute && !isChatShowcaseRoute && !snakePrototype) {',
              "   loadBundledPlugins();",
              " }",
              "+if (isChatShowcaseRoute) {",
              '+  import("./components/Gallery/ChatShowcase").then(({ ChatShowcase }) => {',
              "+    ReactDOM.createRoot(root).render(<ChatShowcase />);",
              "+  });",
              "+}",
            ],
          },
        ],
      },
    ],
  };
  const editResult: NormalizedChatMessage = {
    id: "sc-tool-edit-res",
    sourceSessionId: `${session}-single`,
    type: "tool_result",
    content: "",
    toolId: "sc-edit-1",
    toolResult: "Updated src/main.tsx (+7 / -1)",
    toolError: false,
  };

  // Completed Bash with output
  const bashOkCall: NormalizedChatMessage = {
    id: "sc-tool-bash-ok-call",
    sourceSessionId: `${session}-single`,
    type: "tool_call",
    timestamp: ts(28),
    content: "pnpm exec vitest run src/components/Gallery/ChatShowcase.test.tsx",
    toolId: "sc-bash-ok",
    toolName: "Bash",
    toolKind: "command",
    toolSummary: "pnpm exec vitest run src/components/Gallery/ChatShowcase.test.tsx",
    toolDetail: "pnpm exec vitest run src/components/Gallery/ChatShowcase.test.tsx",
    toolInput: { command: "pnpm exec vitest run src/components/Gallery/ChatShowcase.test.tsx" },
    toolDurationMs: 1420,
    toolExitCode: 0,
  };
  const bashOkRes: NormalizedChatMessage = {
    id: "sc-tool-bash-ok-res",
    sourceSessionId: `${session}-single`,
    type: "tool_result",
    content: "",
    toolId: "sc-bash-ok",
    toolResult: " ✓ src/components/Gallery/ChatShowcase.test.tsx (6 tests) 412ms\n Test Files  1 passed (1)\n      Tests  6 passed (6)",
    toolError: false,
  };

  // Error tool
  const bashErrCall: NormalizedChatMessage = {
    id: "sc-tool-bash-err-call",
    sourceSessionId: `${session}-err`,
    type: "tool_call",
    timestamp: ts(29),
    content: "bash scripts/check-file-sizes.sh --fail",
    toolId: "sc-bash-err",
    toolName: "Bash",
    toolKind: "command",
    toolSummary: "bash scripts/check-file-sizes.sh --fail",
    toolDetail: "bash scripts/check-file-sizes.sh --fail",
    toolInput: { command: "bash scripts/check-file-sizes.sh --fail" },
    toolExitCode: 1,
    toolDurationMs: 318,
  };
  const bashErrRes: NormalizedChatMessage = {
    id: "sc-tool-bash-err-res",
    sourceSessionId: `${session}-err`,
    type: "tool_result",
    content: "",
    toolId: "sc-bash-err",
    toolResult: "ERROR: src/components/ExampleOversized.tsx has 1248 lines (limit: 1200)\nExit status 1",
    toolError: true,
  };

  return [
    ...reduceToolEvents([runningMsg]),
    ...reduceToolEvents([editCall, editResult]),
    ...reduceToolEvents([bashOkCall, bashOkRes]),
    ...reduceToolEvents([bashErrCall, bashErrRes]),
    ...reduceToolEvents(groupedRaw),
  ];
}

export const CODE_SHORT_MESSAGE: NormalizedChatMessage = {
  id: "sc-code-short",
  type: "assistant",
  timestamp: ts(32),
  content: `Short Rust snippet:

\`\`\`rust
pub fn clamp_wipe_percent(value: f64) -> f64 {
    value.clamp(0.0, 100.0)
}
\`\`\``,
};

export const CODE_LONG_MESSAGE: NormalizedChatMessage = {
  id: "sc-code-long",
  type: "assistant",
  timestamp: ts(33),
  content: `Long multi-language code blocks (triggers line collapse, Copy, Expand, and Fullscreen):

\`\`\`typescript
export interface MediaLeaseEntry {
  readonly path: string;
  readonly url: string;
  readonly mimeType: string;
  readonly expiresAtMs: number;
}

export class OfflineMediaLeasePool {
  private readonly entries = new Map<string, MediaLeaseEntry>();
  private readonly blobUrls: string[] = [];

  registerBlob(path: string, blob: Blob, ttlMs = 600_000): MediaLeaseEntry {
    const url = URL.createObjectURL(blob);
    this.blobUrls.push(url);
    const entry: MediaLeaseEntry = {
      path,
      url,
      mimeType: blob.type || "application/octet-stream",
      expiresAtMs: Date.now() + ttlMs,
    };
    this.entries.set(path, entry);
    return entry;
  }

  resolve(path: string): string {
    const hit = this.entries.get(path);
    if (!hit) {
      throw new Error(\`No offline lease registered for \${path}\`);
    }
    if (hit.expiresAtMs <= Date.now()) {
      this.entries.delete(path);
      throw new Error(\`Media lease expired for \${path}\`);
    }
    return hit.url;
  }

  dispose(): void {
    for (const url of this.blobUrls.splice(0)) {
      URL.revokeObjectURL(url);
    }
    this.entries.clear();
  }
}
\`\`\`

\`\`\`sql
SELECT
  b.kind,
  COUNT(*) AS total_renders,
  ROUND(AVG(b.load_ms), 2) AS avg_load_ms,
  SUM(CASE WHEN b.opened_inspector THEN 1 ELSE 0 END) AS inspector_opens
FROM showcase_block_telemetry b
WHERE b.session_id = 'v24-chat-showcase'
GROUP BY b.kind
ORDER BY total_renders DESC;
\`\`\``,
};

export const MERMAID_MESSAGE: NormalizedChatMessage = {
  id: "sc-mermaid",
  type: "assistant",
  timestamp: ts(34),
  content: `Interactive Mermaid diagrams (pan, zoom, and Fullscreen):

\`\`\`mermaid
flowchart LR
  User["User / Agent Turn"] --> Scanner["DsBlockScanner"]
  Scanner --> Prose["RichMarkdown + CollapsibleMessageBody"]
  Scanner --> Media["Audio · Video · Model3D · Compare"]
  Scanner --> Boards["ds-canvas · ds-html · ds-choice"]
  Media --> Lease["MediaLeaseLoader (Blob URL)"]
  Media --> Inspector["Right-side MediaInspectorView"]
\`\`\`

\`\`\`mermaid
sequenceDiagram
  participant Bubble as MessageBubble
  participant Lease as MediaLeaseLoader
  participant Coord as MediaCoordinator
  participant Drawer as MediaInspectorView

  Bubble->>Lease: leaseLocalMedia(tabId, "/showcase/media/crystal-rig.glb")
  Lease-->>Bubble: blob:... (model/gltf-binary)
  Bubble->>Coord: claimWebGl(viewerId)
  Bubble->>Drawer: inspectMedia({ kind: "model3d", src, clip: "Spin_Idle" })
  Drawer->>Coord: suspend inline viewport & mount inspector
\`\`\``,
};

const DASHBOARD_HTML = `<div class="p-4 rounded-xl bg-slate-950 text-slate-100 font-sans border border-slate-800">
  <div class="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-slate-800">
    <div>
      <div class="text-[10px] uppercase tracking-widest text-sky-400 font-semibold">Sandboxed Tailwind v4 Widget</div>
      <h3 class="text-sm font-semibold text-white mt-0.5">v24 Render Pipeline Telemetry</h3>
    </div>
    <div class="flex gap-1.5" id="filter-bar">
      <button type="button" data-mode="all" class="px-2.5 py-1 text-xs rounded-full bg-sky-500/20 text-sky-300 border border-sky-400/40 cursor-pointer">All</button>
      <button type="button" data-mode="gpu" class="px-2.5 py-1 text-xs rounded-full bg-slate-800 text-slate-300 border border-slate-700 cursor-pointer">GPU</button>
      <button type="button" data-mode="io" class="px-2.5 py-1 text-xs rounded-full bg-slate-800 text-slate-300 border border-slate-700 cursor-pointer">Lease I/O</button>
    </div>
  </div>
  <div class="grid grid-cols-3 gap-2.5 my-3">
    <div class="rounded-lg bg-slate-900/90 border border-slate-800 p-2.5">
      <div class="text-[10px] text-slate-400 uppercase">Median Frame</div>
      <div class="text-lg font-bold text-emerald-400" id="metric-a">6.4 ms</div>
    </div>
    <div class="rounded-lg bg-slate-900/90 border border-slate-800 p-2.5">
      <div class="text-[10px] text-slate-400 uppercase">Active Leases</div>
      <div class="text-lg font-bold text-sky-400" id="metric-b">10 Blobs</div>
    </div>
    <div class="rounded-lg bg-slate-900/90 border border-slate-800 p-2.5">
      <div class="text-[10px] text-slate-400 uppercase">Dropped Frames</div>
      <div class="text-lg font-bold text-violet-400" id="metric-c">0</div>
    </div>
  </div>
  <svg viewBox="0 0 360 88" class="w-full h-22 rounded-lg bg-slate-900/70 p-2" role="img" aria-label="Frame time bar chart">
    <g fill="#38bdf8">
      <rect x="12" y="42" width="26" height="36" rx="4" opacity="0.7" />
      <rect x="50" y="28" width="26" height="50" rx="4" opacity="0.8" />
      <rect x="88" y="34" width="26" height="44" rx="4" opacity="0.75" />
      <rect x="126" y="18" width="26" height="60" rx="4" opacity="0.9" />
      <rect x="164" y="24" width="26" height="54" rx="4" opacity="0.85" />
      <rect x="202" y="14" width="26" height="64" rx="4" />
      <rect x="240" y="30" width="26" height="48" rx="4" opacity="0.8" />
      <rect x="278" y="20" width="26" height="58" rx="4" opacity="0.9" />
      <rect x="316" y="26" width="26" height="52" rx="4" opacity="0.85" />
    </g>
    <polyline fill="none" stroke="#a78bfa" stroke-width="2.2" points="25,40 63,26 101,32 139,16 177,22 215,12 253,28 291,18 329,24" />
  </svg>
  <script>
    const presets = {
      all: ["6.4 ms", "10 Blobs", "0"],
      gpu: ["4.1 ms", "1 WebGL", "0"],
      io: ["1.2 ms", "10 Blobs", "100% hit"]
    };
    document.querySelectorAll("#filter-bar button").forEach((btn) => {
      btn.addEventListener("click", () => {
        const mode = btn.getAttribute("data-mode") || "all";
        const vals = presets[mode] || presets.all;
        document.getElementById("metric-a").textContent = vals[0];
        document.getElementById("metric-b").textContent = vals[1];
        document.getElementById("metric-c").textContent = vals[2];
        document.querySelectorAll("#filter-bar button").forEach((b) => {
          const active = b === btn;
          b.className = active
            ? "px-2.5 py-1 text-xs rounded-full bg-sky-500/20 text-sky-300 border border-sky-400/40 cursor-pointer"
            : "px-2.5 py-1 text-xs rounded-full bg-slate-800 text-slate-300 border border-slate-700 cursor-pointer";
        });
      });
    });
  </script>
</div>`;

export const RICH_BLOCK_MESSAGES: readonly NormalizedChatMessage[] = [
  {
    id: "sc-block-images",
    type: "assistant",
    timestamp: ts(40),
    content: `**Single \`<ds-image>\`** — click to open Fullscreen lightbox:

<ds-image src="${SHOWCASE_PATHS.imageSingle}" />

**Multi-image gallery (\`sources='[...]'\`)** — click any tile for Fullscreen gallery navigation:

<ds-image sources='${JSON.stringify([...SHOWCASE_PATHS.imageGallery])}' />`,
  },
  {
    id: "sc-block-audio",
    type: "assistant",
    timestamp: ts(41),
    content: `**\`<ds-audio>\` Voice Auditions** — press Play on both to verify single-active-playback and open the \`⋮\` card menu for file actions:

<ds-audio src="${SHOWCASE_PATHS.audioWarm}" label="Voice Audition A — Warm Chord" meta="22 kHz PCM WAV · 2.2s" />

<ds-audio src="${SHOWCASE_PATHS.audioBright}" label="Voice Audition B — Bright Arpeggio" meta="22 kHz PCM WAV · 2.2s" />`,
  },
  {
    id: "sc-block-video",
    type: "assistant",
    timestamp: ts(42),
    content: `**\`<ds-video>\`** — real offline H.264 MP4 with locked 16:9 inline frame on Play, offscreen auto-pause, right-side **Inspect**, and glass **Fullscreen**:

<ds-video src="${SHOWCASE_PATHS.videoTurntable}" poster="${SHOWCASE_PATHS.videoPoster}" label="Shader Wave Turntable" meta="H.264 · 160×96 · 2.5s" />`,
  },
  {
    id: "sc-block-model3d",
    type: "assistant",
    timestamp: ts(43),
    content: `**\`<ds-model3d>\`** — click **▶ 3D** to mount the live binary glTF 2.0 crystal inside the locked frame with **2 NLA animation clips** (\`Spin_Idle\`, \`Bounce_Pulse\`), lighting presets, PBR/Clay/Wire shading, **Inspect**, and **Fullscreen**:

<ds-model3d src="${SHOWCASE_PATHS.modelCrystal}" poster="${SHOWCASE_PATHS.modelPoster}" clip="Spin_Idle" label="Faceted Crystal Rig" meta="glTF 2.0 (.glb) · 2 NLA clips" />`,
  },
  {
    id: "sc-block-compare",
    type: "assistant",
    timestamp: ts(44),
    content: `**\`<ds-compare>\`** — drag the wipe handle (or focus slider and press \`←\` / \`→\`), open **Fullscreen**, or inspect side-by-side:

<ds-compare before="${SHOWCASE_PATHS.compareBefore}" after="${SHOWCASE_PATHS.compareAfter}" label="Wireframe Pass vs ACES PBR" meta="4 SPP → 256 SPP" />`,
  },
  {
    id: "sc-block-canvas",
    type: "assistant",
    timestamp: ts(45),
    content: `**\`<ds-canvas>\`** — mixed \`domios.canvas/2\` board containing \`image\`, \`audio\`, \`video\`, \`model3d\`, \`compare\`, \`html\`, and \`note\` cards with **Fullscreen** pan/zoom:

<ds-canvas src="${SHOWCASE_PATHS.canvasBoard}" />`,
  },
  {
    id: "sc-block-choice-open",
    type: "assistant",
    timestamp: ts(46),
    content: `**\`<ds-choice>\` (Pending — click an option to test live state transition & action toast):**

<ds-choice options='["Approve v3","Request changes","Discuss in thread"]' />`,
  },
  {
    id: "sc-block-choice-done",
    type: "assistant",
    timestamp: ts(47),
    content: `**\`<ds-choice>\` (Already chosen state):**

<ds-choice options='["Ship dark + light","Keep dark only"]' />`,
  },
  {
    id: "sc-block-html",
    type: "assistant",
    timestamp: ts(48),
    content: `**\`<ds-html>\`** — sandboxed Tailwind v4 interactive dashboard + SVG chart with **Fullscreen**:

<ds-html>${DASHBOARD_HTML}</ds-html>`,
  },
  {
    id: "sc-block-doc-page-guide",
    type: "assistant",
    timestamp: ts(49),
    content: `**\`<ds-document>\` (Markdown & Interactive CSV Table), \`<ds-page>\`, and \`<ds-guide>\`** — offline file previews with sorting/filtering table, Fullscreen, \`⋮\` menu, and interactive Guide card:

<ds-document src="${SHOWCASE_PATHS.docMetricsCsv}" />

<ds-document src="${SHOWCASE_PATHS.docRelease}" />

<ds-page src="${SHOWCASE_PATHS.pageHtml}" />

<ds-guide section="chat-blocks" />`,
  },
  ...ENTITY_CARD_MESSAGES,
];
