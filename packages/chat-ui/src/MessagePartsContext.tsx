import { createContext, useContext, type ComponentProps } from "react";
import { t } from "@codeterm/chat-core";

export interface MessagePartsSelection {
  selected?: (id: string) => boolean;
  cursor?: (id: string) => boolean;
  selecting?: boolean;
  joinNext?: (id: string) => boolean;
  preview?: string | null;
}

export type MessagePartsContextValue = {
  id: string;
  source: string;
} & MessagePartsSelection;

export const MessagePartsContext = createContext<MessagePartsContextValue | null>(null);

const UNSET_SELECTION = Symbol("unset-message-parts-selection");
export const IDLE_MESSAGE_PARTS_SELECTION: MessagePartsSelection = {};

// Separate selection-only channel so streamed source updates never re-render completed MessagePartView blocks.
export const MessagePartsSelectionContext = createContext<MessagePartsSelection | null | typeof UNSET_SELECTION>(UNSET_SELECTION);
const IDLE_FALLBACK_CONTEXT = createContext<MessagePartsContextValue | null>(null);

export function MessagePartView({ node: _node, ...props }: ComponentProps<"div"> & { node?: unknown }) {
  const selectionCtx = useContext(MessagePartsSelectionContext);
  const fullContext = useContext(selectionCtx === UNSET_SELECTION ? MessagePartsContext : IDLE_FALLBACK_CONTEXT);
  const selection = selectionCtx === UNSET_SELECTION ? fullContext : selectionCtx;
  const id = (props as Record<string, unknown>)["data-message-part-id"];
  const part = typeof id === "string" && selection ? { selection, id } : null;
  const selected = part?.selection.selected?.(part.id);
  const attributes = part ? {
    role: "group", "aria-label": t("Message part"), tabIndex: part.selection.cursor?.(part.id) ? 0 : -1,
    "aria-keyshortcuts": "Alt+ArrowUp Alt+ArrowDown Shift+ArrowUp Shift+ArrowDown Space",
    "data-selected": selected || undefined, "data-preview": part.selection.preview === part.id || undefined,
  } : {};
  return <div {...props} {...attributes}>
    {part?.selection.selecting && <span className="ct-part-gutter" data-message-gutter="" aria-hidden="true">
      <span className="ct-msg-bead" data-selected={selected || undefined} />
      {part.selection.joinNext?.(part.id) && <span className="ct-part-thread" />}
    </span>}
    {props.children}
  </div>;
}
