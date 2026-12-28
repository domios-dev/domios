import { useContext, useRef, useState } from "react";
import type { ChatCardMenuItem } from "@codeterm/chat-ui";
import { t } from "../../../i18n";
import { askGeneralAgent } from "../../../lib/generalAgent";
import { useMuxStateStore, type MuxStateStore } from "../../../store/multiplexer/selectorStore";
import { MuxStateStoreContext } from "../../../store/multiplexer/context";

export function isTranscriptionFailure(reason: string | null | undefined): boolean {
  return /^Voice transcription failed(?::|$)/.test(reason ?? "");
}

export function useTranscriberSetupAction(enabled: boolean, sourceStore?: MuxStateStore): { action?: ChatCardMenuItem; error: string | null } {
  const inheritedStore = useContext(MuxStateStoreContext);
  const store = sourceStore ?? inheritedStore;
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const running = useRef(false);
  async function setup() {
    if (!enabled || !store || running.current) return;
    running.current = true;
    setPending(true);
    setError(null);
    try {
      await askGeneralAgent(store.getState(), "Voice transcription failed. Help me set up the voice transcriber in Domios.");
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      running.current = false;
      setPending(false);
    }
  }
  return { action: enabled ? { label: t("Set up transcriber"), disabled: pending || !store, onSelect: () => { void setup(); } } : undefined, error };
}

export function TranscriberSetupAction({ reason }: { reason: string }) {
  const store = useMuxStateStore();
  const { action, error } = useTranscriberSetupAction(true, store);
  return <span role="status" aria-label={reason}>
    <span>{reason}</span>
    <button type="button" className="ct-delivery__retry" disabled={action?.disabled} onClick={action?.onSelect}>{action?.label}</button>
    {error && <span role="alert">{error}</span>}
  </span>;
}
