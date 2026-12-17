import "./composerMentionPicker.css";
import { useEffect, useImperativeHandle, type Ref, type RefObject } from "react";
import { ComposerMentionPicker } from "./ComposerMentionPicker";
import { useComposerMentions } from "./useComposerMentions";
import { useComposerMentionSources } from "./useComposerMentionSources";
import { useComposerMentionAnchor } from "./useComposerMentionAnchor";
import type { ComposerMention, MentionQuery } from "../../lib/composerMentions";
import type { ComposerActionOptions } from "../../lib/mentionSources/actions";
import type { TextRange } from "./composerMentionTokens";

export type ComposerMentionsHandle = Pick<ReturnType<typeof useComposerMentions>, "handleKey" | "syncSelection">;

export function ComposerMentions({ tabId, input, setInput, onPicked, textareaRef, anchorRef, ref, onInsert, tokens, onActiveChange, actionOptions }: {
  tabId: string;
  input: string;
  setInput: (text: string) => void;
  onPicked: () => void;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  anchorRef: RefObject<HTMLElement | null>;
  ref: Ref<ComposerMentionsHandle>;
  onInsert?: (mention: ComposerMention, query: MentionQuery) => void;
  tokens?: readonly TextRange[];
  onActiveChange?: (active: boolean) => void;
  actionOptions?: ComposerActionOptions;
}) {
  const sources = useComposerMentionSources(tabId);
  const picker = useComposerMentions(input, setInput, onPicked, textareaRef, sources.registry, sources.scope, onInsert, tokens, actionOptions);
  const anchorPoint = useComposerMentionAnchor(textareaRef, picker.active, picker.queryStart, picker.session);
  useEffect(() => {
    onActiveChange?.(picker.active);
  }, [picker.active, onActiveChange]);
  useImperativeHandle(ref, () => ({ handleKey: picker.handleKey, syncSelection: picker.syncSelection }));
  return <ComposerMentionPicker key={picker.session} {...picker} onHighlight={picker.setHighlighted}
    onPick={picker.pick} onClose={picker.close} triggerRef={anchorRef} anchorPoint={anchorPoint} />;
}
