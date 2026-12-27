import { InlineErrorNotice } from "../../shared/ErrorNotice";
import type { LocalRecordingCaptureState } from "./localRecordingCaptureModel";
import { t } from "../../../i18n";

function statusMessage(state: LocalRecordingCaptureState): string {
  switch (state.phase) {
    case "starting": return t("Starting hardware voice recording.");
    case "recording": return t("Hardware voice recording is active.");
    case "stopping": return t("Stopping hardware voice recording and releasing the microphone.");
    case "transcribing": return t("Transcribing the voice clip for its captured recipient.");
    case "error": return t("Hardware voice recording failed.");
    case "disabled":
    case "armed": return "";
  }
}

export function LocalRecordingCaptureStatus({ state }: {
  state: LocalRecordingCaptureState;
}) {
  if (state.phase === "disabled" || state.phase === "armed") return null;
  return (
    <div className="sr-only">
      {state.phase !== "error" && (
        <p role="status" aria-live="polite" aria-atomic="true">{statusMessage(state)}</p>
      )}
      {state.error && <InlineErrorNotice error={state.error} operation="recording this voice note" blocking />}
    </div>
  );
}
