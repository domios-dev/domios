import { createContext, useContext } from "react";
import { useLiveBinding, type LiveBindingSource } from "./liveBinding";
import type { ChoiceBlockState } from "./choiceBlockModel";

export interface ChoiceBindingSnapshot {
  source: LiveBindingSource<ChoiceBlockState | null> | undefined;
  messageId: string;
  state: ChoiceBlockState | null;
}

export const ChoiceBindingContext = createContext<ChoiceBindingSnapshot | null>(null);

export function useChoiceBinding(source: ChoiceBindingSnapshot["source"], messageId: string): ChoiceBlockState | null {
  const parent = useContext(ChoiceBindingContext);
  const shared = parent !== null && parent.source === source && parent.messageId === messageId;
  const own = useLiveBinding(shared ? undefined : source, messageId, null);
  return shared ? parent.state : own;
}
