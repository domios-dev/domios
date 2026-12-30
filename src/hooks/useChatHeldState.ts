import { useContext } from "react";
import { useHeldState } from "./useHeldState";
import { ChatStateJournalScope, ChatStateWriter, recordChatStateWrite } from "../lib/chatStateJournal";

export function useChatHeldState<T>(initial: T, writer: ChatStateWriter): [T, (next: T) => void] {
  const tabId = useContext(ChatStateJournalScope);
  return useHeldState(initial, (changed, next) => recordChatStateWrite(tabId, writer, changed,
    writer === ChatStateWriter.ScrollShowDown && typeof next === "boolean" ? Number(next) : undefined));
}
