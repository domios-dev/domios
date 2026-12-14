import { remoteChatFailure } from "./remoteChatState";

const MAX_INDEX_WAITS = 3;
const MAX_BUSY_WAITS = 2;
const MAX_BUSY_MS = 60_000;

interface Ports {
  prepare(tabId: string): Promise<void>;
  wait(milliseconds: number): Promise<void>;
}

export interface PreviewRefusal {
  code: string;
  detail: string;
}

export function previewRefusal(error: unknown): PreviewRefusal | null {
  const { code, raw } = remoteChatFailure(error);
  return code?.startsWith("preview_") ? { code, detail: raw } : null;
}

// Peers from before reason codes answer every refusal, including a cold index, this way.
function isUnexplainedRefusal(error: unknown): boolean {
  const { status, raw } = remoteChatFailure(error);
  return status === 404 && /(?:Preview|Media) unavailable/.test(raw);
}

/** Runs a preview request and waits out refusals the daemon reports as temporary. */
export function createPreviewRecovery({ prepare, wait }: Ports) {
  return async <T>(tabId: string, load: () => Promise<T>): Promise<T> => {
    let indexWaits = 0;
    let busyWaits = 0;
    for (;;) {
      try {
        return await load();
      } catch (error) {
        const refusal = previewRefusal(error);
        if (refusal?.code === "preview_indexing" && indexWaits < MAX_INDEX_WAITS) {
          indexWaits += 1;
          await prepare(tabId);
        } else if (refusal?.code === "preview_busy" && busyWaits < MAX_BUSY_WAITS) {
          busyWaits += 1;
          const requested = Number(refusal.detail.match(/(\d+) ms/)?.[1] ?? 1_000);
          await wait(Math.min(requested, MAX_BUSY_MS));
        } else if (!refusal && indexWaits === 0 && isUnexplainedRefusal(error)) {
          indexWaits = MAX_INDEX_WAITS;
          await prepare(tabId);
        } else {
          throw error;
        }
      }
    }
  };
}
