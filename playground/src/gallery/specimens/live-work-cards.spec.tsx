import type { CSSProperties } from "react";
import { DEFAULT_THEME, themeToCSS } from "../../../../src/lib/themeCss";
import { LiveWorkCards, LiveWorkInChat, LiveWorkMatrix } from "../../concepts/live-work/LiveWork";
import { defineSpecimen } from "../types";

type View = "cards" | "chat" | "matrix";

function LiveWorkStage({ view }: { view: View }) {
  return (
    <div style={{ ...themeToCSS(DEFAULT_THEME), color: "var(--ct-fg)", background: "var(--ct-bg)", padding: 24, minHeight: 520 } as CSSProperties}>
      {view === "cards" ? <LiveWorkCards /> : view === "chat" ? <LiveWorkInChat /> : <LiveWorkMatrix />}
    </div>
  );
}

export default defineSpecimen({
  id: "live-work-cards", title: "Live work cards", category: "Chat", stage: "full",
  where: "playground/src/concepts/live-work (concept; would live in packages/chat-ui/src/toolcard)",
  notes: "A live preview of what the agent is doing now, fed by each harness's in-progress events.",
  Component: LiveWorkStage,
  states: [
    { id: "cards", label: "All cards · who feeds them", props: { view: "cards" } },
    { id: "chat", label: "In the chat · one live card", props: { view: "chat" } },
    { id: "matrix", label: "Harness matrix", props: { view: "matrix" } },
  ],
});
