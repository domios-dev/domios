import { buildHtmlPreviewDocument, readThemeVars, SandboxedHtmlFrame } from "../../../../packages/chat-ui/src/HtmlPreviewBlock";
import { defineSpecimen } from "../types";

// A page taller than the preview cap, so the frame scrolls inside: the bar must match the app's thin one.
const TALL = `<h1 style="font:600 28px Georgia">Product weekly</h1>${Array.from({ length: 30 }, (_, i) => `<p>Line ${i + 1}: the acceptance database is ready, every merge builds an image and a chart.</p>`).join("")}`;
const WIDE = `<pre style="margin:0">${"wide content that does not wrap ".repeat(12)}</pre>${TALL}`;

function HtmlPreviewScroll({ source }: { source: string }) {
  return <SandboxedHtmlFrame title="Local file" doc={buildHtmlPreviewDocument(source, readThemeVars(), "")}
    style={{ width: 520, height: 320, border: "1px solid var(--ct-border)", borderRadius: 8, background: "var(--ct-bg)" }} />;
}

export default defineSpecimen({
  id: "html-preview-scroll",
  title: "HTML preview scrolling",
  category: "Chat",
  where: "packages/chat-ui/src/HtmlPreviewBlock.tsx",
  stage: "wide",
  Component: HtmlPreviewScroll,
  states: [
    { id: "tall", label: "Taller than the frame", props: { source: TALL } },
    { id: "wide", label: "Wider and taller than the frame", props: { source: WIDE } },
  ],
});
