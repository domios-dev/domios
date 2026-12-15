import type { SlashCommand } from "@codeterm/chat-core";
import { CollapsibleMessageBody } from "./CollapsibleMessageBody";
import { RichMarkdown, TEXT_WRAP_CLASS } from "./MarkdownBody";

export const COMMAND_OUTPUT_TAG = "local-command-stdout";

/** What a command printed, when the row holds nothing but that. */
export function commandOutputText(commands: readonly SlashCommand[]): string | null {
  return commands.length > 0 && commands.every((command) => command.name === COMMAND_OUTPUT_TAG)
    ? commands.map((command) => command.stdout ?? "").join("\n\n") : null;
}

/** The agent's own answer to a command: plain text in the conversation, set quieter than a reply. */
export function CommandOutput({ text, fontScale, sourceIdentity }: {
  text: string; fontScale?: React.ComponentProps<typeof RichMarkdown>["fontScale"]; sourceIdentity: string;
}) {
  return (
    <div className="ct-chat-message-row ct-chat-message-row--agent mb-3 w-full min-w-0">
      <div className="ct-chat-message-column relative w-full min-w-0" role="group" aria-label="Command output">
        <CollapsibleMessageBody
          streaming={false}
          contentLength={text.length}
          resetKey={sourceIdentity}
          className={`min-w-0 max-w-full text-sm leading-relaxed select-text cursor-text ${TEXT_WRAP_CLASS}`}
          style={{ color: "var(--ct-muted-fg)" }}
        >
          <RichMarkdown text={text} fontScale={fontScale} sourceIdentity={sourceIdentity} interactivePreviews={false} localArtifacts={false} />
        </CollapsibleMessageBody>
      </div>
    </div>
  );
}
