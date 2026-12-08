import ReactDOM from "react-dom/client";
import { EmbeddedAppSurface } from "./components/Apps/nativeSurface/EmbeddedAppSurface";
import { installEmbeddedDaemonRelay } from "./components/Apps/nativeSurface/embeddedDaemonRelay";
import { sendToHost, subscribeHostMessages } from "./components/Apps/nativeSurface/nativeSurfaceIpc";
import "./styles/globals.css";
import "./components/Apps/workspaceApps.css";
import "./components/Apps/appFrameSwap.css";

// Entry of app-embed.html: one native child webview per Workspace App on macOS and Linux. It
// opens no daemon connection: WebKit limits connections per host across the host and its surfaces.
installEmbeddedDaemonRelay({ send: sendToHost, subscribe: subscribeHostMessages });
ReactDOM.createRoot(document.getElementById("root")!).render(<EmbeddedAppSurface />);
document.documentElement.dataset.codetermMounted = "true";
