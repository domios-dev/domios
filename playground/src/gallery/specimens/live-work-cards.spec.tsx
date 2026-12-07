import type { CSSProperties } from "react";
import { DEFAULT_THEME, themeToCSS } from "../../../../src/lib/themeCss";
import { LiveWorkInChat, LiveWorkMatrix, LiveWorkRunning } from "../../concepts/live-work/LiveWork";
import { ChatBottomBar } from "../ChatBottomBar";
import { agentTab } from "../fixtures";
import { defineSpecimen } from "../types";

type View = "running" | "chat" | "matrix";
const tab = agentTab("fixture-live-work", { title: "Iris", agent_state: { state: "working" } } as Parameters<typeof agentTab>[1]);

function LiveWorkStage({ view }: { view: View }) {
  return (
    <div className="gallery-fill" style={{ ...themeToCSS(DEFAULT_THEME), color: "var(--ct-fg)", background: "var(--ct-bg)", padding: 24, boxSizing: "border-box" } as CSSProperties}>
      {view === "running" && <LiveWorkRunning />}
      {view === "chat" && <div className="flex flex-col" style={{ minHeight: 560 }}>
        <div className="min-h-0 flex-1"><LiveWorkInChat /></div>
        <div style={{ maxWidth: "48rem", width: "100%", margin: "16px auto 0" }}><ChatBottomBar tab={tab} /></div>
      </div>}
      {view === "matrix" && <LiveWorkMatrix />}
    </div>
  );
}

export default defineSpecimen({
  id: "live-work-cards", title: "Live work", category: "Chat", stage: "full",
  where: "packages/chat-ui/src/toolcard/LivePreview.tsx · ToolCardFrame · ToolRunCard · CommandGroupCard",
  notes: "Shipped components: a running call is its own row, with a thin grey flow on its top edge and a fixed-height preview that folds away when it ends.",
  Component: LiveWorkStage,
  states: [
    { id: "running", label: "Running calls · command, edit, fetch, MCP, group", props: { view: "running" } },
    { id: "chat", label: "In the chat · with the composer", props: { view: "chat" } },
    { id: "matrix", label: "Which harness feeds it", props: { view: "matrix" } },
  ],
});
