import { RichMarkdown } from "@codeterm/chat-ui/MarkdownBody";
import type { PromptDocument } from "../../lib/types";

export function PromptDocumentView({ document }: { document: PromptDocument }) {
  return (
    <section
      aria-label={document.title}
      data-testid="prompt-document"
      tabIndex={0}
      className="mb-2 max-h-[45vh] select-text overflow-y-auto rounded-lg border px-3.5 py-3 text-sm"
      style={{ borderColor: "var(--ct-border)", background: "var(--ct-surface)", color: "var(--ct-fg)" }}
    >
      <h2 className="mb-1.5 text-xs font-medium" style={{ color: "var(--ct-muted-fg)" }}>{document.title}</h2>
      <RichMarkdown text={document.markdown} interactivePreviews={false} />
    </section>
  );
}
