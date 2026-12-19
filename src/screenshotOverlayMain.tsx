import ReactDOM from "react-dom/client";
import { ScreenshotOverlayWindow } from "./components/Screenshot/ScreenshotOverlayWindow";
import "./components/Screenshot/screenshotOverlay.css";

const params = new URLSearchParams(window.location.search);
const slot = Number.parseInt(params.get("slot") ?? "0", 10);
const initialSessionId = params.get("session") ?? "";
const initialMonitorId = params.get("monitor") ?? "";

const root = document.getElementById("root")!;
ReactDOM.createRoot(root).render(
  <ScreenshotOverlayWindow
    slot={Number.isFinite(slot) ? slot : 0}
    initialSessionId={initialSessionId}
    initialMonitorId={initialMonitorId}
  />,
);
