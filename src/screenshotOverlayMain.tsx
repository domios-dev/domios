import ReactDOM from "react-dom/client";
import { initI18n } from "./i18n";
import { RecordingStopPill } from "./components/Screenshot/RecordingStopPill";
import { ScreenshotOverlayWindow } from "./components/Screenshot/ScreenshotOverlayWindow";
import { nativeBridge } from "./lib/nativeBridge";
import "./components/Screenshot/screenshotOverlay.css";

const params = new URLSearchParams(window.location.search);
const slot = Number.parseInt(params.get("slot") ?? "0", 10);
const initialSessionId = params.get("session") ?? "";
const initialMonitorId = params.get("monitor") ?? "";

const stopRecording = (discard: boolean) => {
  void nativeBridge.screenRecording?.stop({ discard }).catch(() => {});
};

const root = document.getElementById("root")!;
void initI18n().catch(() => undefined).then(() => {
  ReactDOM.createRoot(root).render(
    params.get("role") === "record" ? (
      <RecordingStopPill onStop={() => stopRecording(false)} onDiscard={() => stopRecording(true)} />
    ) : (
      <ScreenshotOverlayWindow
        slot={Number.isFinite(slot) ? slot : 0}
        initialSessionId={initialSessionId}
        initialMonitorId={initialMonitorId}
      />
    ),
  );
});
