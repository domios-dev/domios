import type { HostAttachDiagnostic } from "@codeterm/chat-core";
import { DEV_BUILD } from "../../lib/devBuild";

type AttachRecord = HostAttachDiagnostic & { at: number; tabId: string; reader: number };
const records: AttachRecord[] | null = DEV_BUILD ? [] : null;
let nextReader = 0;

/** Bounded structural evidence only: never a row ID, body, raw error, or provider payload. */
export function createChatAttachDiagnostic(tabId: string): ((event: HostAttachDiagnostic) => void) | undefined {
  if (!records) return undefined;
  const reader = ++nextReader;
  return event => {
    records.push({ ...event, epoch: event.epoch?.slice(0, 256) ?? null, at: performance.now(), tabId, reader });
    if (records.length > 128) records.splice(0, records.length - 128);
  };
}

declare global {
  interface Window { __chatAttachTrace?: { snapshot: () => readonly AttachRecord[]; clear: () => void } }
}
if (records && typeof window !== "undefined") window.__chatAttachTrace = {
  snapshot: () => records.map(record => ({ ...record })),
  clear: () => { records.length = 0; },
};
