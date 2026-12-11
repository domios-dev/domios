import { useMemo } from "react";
import { useChatBlockHost } from "../../../packages/chat-ui/src/blocks/ChatBlockHost";
import { useLiveBinding, type LiveBindingSource } from "../../../packages/chat-ui/src/blocks/liveBinding";
import { splitTaskLabel, truncateChipTitle } from "../../../packages/chat-ui/src/codeterm/ReferenceChip";
import { composerTokenMarkers } from "./composerMentionTokens";

export function useComposerTaskLabels(canonical: string, tabId: string) {
  const host = useChatBlockHost();
  const binding = host.mentions?.binding;
  const ids = JSON.stringify([...new Set(composerTokenMarkers(canonical).filter(marker => marker.kind === "task").map(marker => marker.id))]);
  const source = useMemo<LiveBindingSource<string> | undefined>(() => {
    if (!binding) return undefined;
    const keys = (JSON.parse(ids) as string[]).map(id => JSON.stringify([tabId, "task", id]));
    return {
      subscribe: binding.subscribe,
      read: () => JSON.stringify(keys.map(key => {
        const value = binding.read(key);
        const id = (JSON.parse(key) as string[])[2];
        const label = splitTaskLabel(value?.title ?? id);
        return [id, [label.key, truncateChipTitle(label.title)].filter(Boolean).join(" ")];
      })),
      refresh: () => keys.forEach(key => binding.refresh(key)),
      retain: () => {
        const releases = keys.map(key => binding.retain?.(key));
        return () => releases.forEach(release => release?.());
      },
    };
  }, [binding, ids, tabId]);
  return new Map<string, string>(JSON.parse(useLiveBinding(source, ids, "[]")));
}
