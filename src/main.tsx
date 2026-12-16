import { DEV_BUILD } from "./lib/devBuild";
import { releaseBootCover } from "./lib/bootCover";
import { appVersion, buildHash } from "./lib/buildStamp";
import { frontendDiagnosticStamp } from "./lib/frontendDiagnosticStamp";
import { installRequestDiagnostics } from "./lib/requestDiagnostics";
import { frontendBootDiagnostic } from "./lib/frontendBootDiagnostic";
import { DaemonFrontendBootstrap } from "./components/DaemonFrontendBootstrap";
import { ensureDaemonRuntime } from "./lib/daemonRuntime";
import ReactDOM from "react-dom/client";
import { App } from "./App";
import { FrontendCrashBoundary } from "./components/FrontendCrashBoundary";
import { WebGate } from "./components/WebGate/WebGate";
import { frontendPrototypeRoute } from "./lib/frontendPrototypeRoute";
import { deferredComponent } from "./components/shared/deferredComponent";
import { loadBundledPlugins } from "./lib/plugins/loader";
import { installToolOutputCardHarness } from "./components/AgentRun/ToolOutputCard.browserHarness";
import { installAgentStateIndicatorHarness } from "./components/Terminal/AgentStateIndicator.browserHarness";
import {
  configureMarkdownLinkOpener,
  installInboundReportCardHarness,
} from "@codeterm/chat-ui";
import { nativeBridge } from "./lib/nativeBridge";
import { neighborNotificationTarget } from "./lib/notificationActions";
import { configureLocalPreviews } from "./lib/configureLocalPreviews";
import { installScrollActivity } from "./lib/scrollActivity";
import { installCodeTermTestChatHandle, isCodeTermFrontendTestMode } from "./components/Terminal/useChatSession";
// Stylesheets load here, never from a component: the plain-Node unit runner
// has no bundler, so a CSS import anywhere in a tested graph is a syntax error.
import "./styles/globals.css";
import "./components/FrontendCrashBoundary.css";
import "./components/Canvas/missionControl/missionControl.css";
import "./components/Canvas/missionControl/missionControlBoard.css";
import "./components/Usage/styles.css";
import "./components/Snake/SnakeGame.css";
import "./components/Screenshot/screenshotOverlay.css";

const MissionControlPrototype = deferredComponent(async () => ({ default: (await import("./components/Canvas/missionControl/MissionControlPrototype")).MissionControlPrototype }));
const SnakeGame = deferredComponent(async () => ({ default: (await import("./components/Snake/SnakeGame")).SnakeGame }));

installRequestDiagnostics();
ensureDaemonRuntime();
if (DEV_BUILD) frontendBootDiagnostic("module-entry", frontendDiagnosticStamp(buildHash(), import.meta.url, {
  appVersion: appVersion(), userAgent: navigator.userAgent, width: window.innerWidth, height: window.innerHeight,
  visualWidth: window.visualViewport?.width ?? window.innerWidth, visualHeight: window.visualViewport?.height ?? window.innerHeight,
  pixelRatio: window.devicePixelRatio, touch: navigator.maxTouchPoints > 0 || "ontouchstart" in window,
  standalone: window.matchMedia("(display-mode: standalone)").matches,
  scrollEnd: "onscrollend" in document.documentElement, overflowAnchor: CSS.supports("overflow-anchor", "auto"),
}));

const root = document.getElementById("root")!;
const prototype = frontendPrototypeRoute(window.location.search);
const missionControlPrototype = prototype === "mission-control";

const searchParams = new URLSearchParams(window.location.search);
const detachedAppId = searchParams.get("appWindow");
const detachedWorkspaceId = searchParams.get("ws") ?? undefined;
const screenshotOverlay = searchParams.get("screenshotOverlay") === "1";
const screenshotSessionId = searchParams.get("session") ?? "";
const screenshotMonitorId = searchParams.get("monitor") ?? "";
const isGalleryRoute = prototype === "gallery";
const isChatShowcaseRoute = searchParams.get("prototype") === "chat-showcase";
const snakePrototype = prototype === "snake";

installToolOutputCardHarness();
installAgentStateIndicatorHarness();
installInboundReportCardHarness(isCodeTermFrontendTestMode());
installCodeTermTestChatHandle();
configureLocalPreviews();
configureMarkdownLinkOpener((url) => nativeBridge.openUrl(url), (url) => neighborNotificationTarget(url) !== null);
installScrollActivity();

if (!missionControlPrototype && !isGalleryRoute && !isChatShowcaseRoute && !snakePrototype && !detachedAppId && !screenshotOverlay) {
  loadBundledPlugins();
}

// The app releases the boot cover once restored; this bounds a gate or failure that never reports ready.
setTimeout(releaseBootCover, 10_000);

if (screenshotOverlay && screenshotSessionId && screenshotMonitorId) {
  import("./components/Screenshot/ScreenshotOverlayWindow").then(({ ScreenshotOverlayWindow }) => {
    ReactDOM.createRoot(root).render(
      <FrontendCrashBoundary>
        <ScreenshotOverlayWindow sessionId={screenshotSessionId} monitorId={screenshotMonitorId} />
      </FrontendCrashBoundary>,
    );
    document.documentElement.dataset.codetermMounted = "true";
    releaseBootCover();
  });
} else if (detachedAppId) {
  import("./components/Apps/DetachedAppWindow").then(({ DetachedAppWindow }) => {
    ReactDOM.createRoot(root).render(
      <FrontendCrashBoundary>
        <DetachedAppWindow appId={detachedAppId} workspaceId={detachedWorkspaceId} />
      </FrontendCrashBoundary>,
    );
    document.documentElement.dataset.codetermMounted = "true";
    releaseBootCover();
  });
} else if (isGalleryRoute) {
  import("./components/Gallery/ComponentGallery").then(({ ComponentGallery }) => {
    ReactDOM.createRoot(root).render(<ComponentGallery />);
    document.documentElement.dataset.codetermMounted = "true";
    releaseBootCover();
  });
} else if (isChatShowcaseRoute) {
  import("./components/Gallery/ChatShowcase").then(({ ChatShowcase }) => {
    ReactDOM.createRoot(root).render(<ChatShowcase />);
    document.documentElement.dataset.codetermMounted = "true";
    releaseBootCover();
  });
} else if (snakePrototype) {
  ReactDOM.createRoot(root).render(<SnakeGame />);
  document.documentElement.dataset.codetermMounted = "true";
  releaseBootCover();
} else {
  ReactDOM.createRoot(root).render(
    <FrontendCrashBoundary>
      {missionControlPrototype ? (
        <MissionControlPrototype />
      ) : (
        <WebGate>
          <DaemonFrontendBootstrap><App /></DaemonFrontendBootstrap>
        </WebGate>
      )}
    </FrontendCrashBoundary>,
  );
  document.documentElement.dataset.codetermMounted = "true";
}
