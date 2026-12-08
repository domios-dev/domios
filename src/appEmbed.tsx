import ReactDOM from "react-dom/client";
import { ensureDaemonRuntime } from "./lib/daemonRuntime";
import { EmbeddedAppSurface } from "./components/Apps/nativeSurface/EmbeddedAppSurface";
import "./styles/globals.css";
import "./components/Apps/workspaceApps.css";
import "./components/Apps/appFrameSwap.css";

// Entry of app-embed.html: one native child webview per Workspace App on macOS and Linux.
ensureDaemonRuntime();
ReactDOM.createRoot(document.getElementById("root")!).render(<EmbeddedAppSurface />);
document.documentElement.dataset.codetermMounted = "true";
