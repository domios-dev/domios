import { createContext, useContext, useLayoutEffect, type ReactNode } from "react";
import "./messageMarker.css";

export interface MessageMarkerState {
  state?: "waiting" | "uncertain" | "question" | "failed";
  label: string;
  content?: ReactNode;
}

const PRIORITY = { waiting: 0, uncertain: 1, question: 2, failed: 3 };
export const MessageMarkerErrorContext = createContext<((error: string | null) => void) | null>(null);
export const MessageMarkerFactsContext = createContext<((marker: MessageMarkerState | undefined) => void) | null>(null);

export function useMessageMarkerFacts(marker: MessageMarkerState | undefined) {
  const publish = useContext(MessageMarkerFactsContext);
  useLayoutEffect(() => { publish?.(marker); }, [publish, marker]);
  useLayoutEffect(() => () => publish?.(undefined), [publish]);
}

export function mergeMessageMarkers(first?: MessageMarkerState, second?: MessageMarkerState): MessageMarkerState | undefined {
  if (!first) return second;
  if (!second) return first;
  const primary = (first.state ? PRIORITY[first.state] : -1) >= (second.state ? PRIORITY[second.state] : -1) ? first : second;
  return { ...primary, label: `${first.label}. ${second.label}`, content: <>{first.content ?? first.label}<div>{second.content ?? second.label}</div></> };
}

export function MessageMarkerGlyph({ marker }: { marker?: MessageMarkerState }) {
  return <svg aria-hidden="true" className="ct-message-marker" data-state={marker?.state} width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.5">
    {marker?.state === "waiting" && <circle cx="6" cy="6" r="2" fill="currentColor" stroke="none" />}
    {marker?.state === "uncertain" && <path d="M6 1.5 10.5 6 6 10.5 1.5 6Z" />}
    {marker?.state === "question" && <rect x="2" y="2" width="8" height="8" rx=".5" />}
    {marker?.state === "failed" && <><path d="M6 1 11 10H1Z" fill="currentColor" stroke="none" /><path d="M6 4v2.5m0 1v1" stroke="var(--ct-surface)" /></>}
  </svg>;
}

export function MessageMarkerReason({ marker }: { marker?: MessageMarkerState }) {
  return marker ? <div className="ct-message-marker-reason" role="note">{marker.content ?? marker.label}</div> : null;
}
