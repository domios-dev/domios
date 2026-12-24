/**
 * Fork inventory (spec S1 "Parity principle & code reuse"): every `IS_WEB` /
 * `isTauriEnv` / `__TAURI_INTERNALS__` branch site in `src/` must be listed here
 * with a decision-vocabulary class. An unlisted (new or moved) fork fails the
 * scan below, forcing the classification conversation at PR time instead of
 * letting a class-(c) parity defect slip in silently.
 *
 * Classes (spec S1 decision vocabulary):
 *   platform-adaptation — UI genuinely different per host (allowed)
 *   transport-shim       — same behavior, different wire (bridge/webApi/webEvents)
 *   capability-gate      — feature present iff daemon/browser capability present
 * "parity-defect" (feature silently absent on web) has zero entries by design —
 * that classification exists in the vocabulary but must never appear below.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

type ForkClass = "platform-adaptation" | "transport-shim" | "capability-gate";

interface ForkSite {
  file: string;
  anchor: string;
  ordinal: number;
  cls: ForkClass;
  note: string;
}

const INVENTORY: ForkSite[] = [
  {"file": "src/lib/transportParityScan.ts", "anchor": "if (!markerAssignment && ((ts.isPropertyAccessExpression(node) && [\"__TAURI_INTERNALS__\", \"__TAURI__\"].includes(node.name.text))", "ordinal": 1, "cls": "capability-gate", "note": "Audits direct native runtime access without choosing a frontend transport"},
  {"file": "src/lib/transportParityScan.ts", "anchor": "&& [\"__TAURI_INTERNALS__\", \"__TAURI__\"].includes(node.argumentExpression.text)))) {", "ordinal": 1, "cls": "capability-gate", "note": "Audits indexed native runtime access without choosing a frontend transport"},

  {"file":"src/lib/nativeBridge.ts","anchor":"export function createNativeBridge(native: boolean = typeof window !== \"undefined\" && \"__TAURI_INTERNALS__\" in window, platform = typeof navigator === \"undefined\" ? \"\" : navigator.platform): NativeBridge {","ordinal":1,"cls":"capability-gate","note":"Native capability detection is independent of the daemon HTTP transport"},
  {"file":"src/lib/daemonBootstrap.ts","anchor":"if (\"__TAURI_INTERNALS__\" in window) return undefined;","ordinal":1,"cls":"capability-gate","note":"Native capability detection is independent of the daemon HTTP transport"},
  {"file":"src/lib/daemonBootstrap.ts","anchor":"if (!(\"__TAURI_INTERNALS__\" in window)) installWebDiagnosticPort(body => baseDaemonTransport().localJson(\"POST\", \"/api/frontend/diagnostic\", body, { signal: AbortSignal.timeout(5000) }));","ordinal":1,"cls":"transport-shim","note":"Browser installs the diagnostic sender the native init script provides on desktop"},
  {"file":"src/lib/buildMismatchGuard.ts","anchor":"isWeb: () => IS_WEB,","ordinal":1,"cls":"platform-adaptation","note":"Only a browser page reloads itself on daemon build drift; the desktop webview is replaced by the app update"},
  {"file":"src/components/Terminal/chatGestureTraceRuntime.ts","anchor":"const body = { stage: \"chat-scroll\", buildSha: diagnosticBuildSha(buildHash()), native: \"__TAURI_INTERNALS__\" in window, injected: false, mounted: true,","ordinal":1,"cls":"capability-gate","note":"Scroll trace diagnostics record which client produced them; behavior is identical"},
  {"file":"src/lib/daemonBootstrap.ts","anchor":"typeof window !== \"undefined\" && \"__TAURI_INTERNALS__\" in window,","ordinal":1,"cls":"capability-gate","note":"Native capability detection is independent of the daemon HTTP transport"},
  {"file":"src/lib/bridge.ts","anchor":"if (Object.prototype.hasOwnProperty.call(NATIVE_COMMANDS, cmd)) return IS_WEB","ordinal":1,"cls":"capability-gate","note":"Native capability detection is independent of the daemon HTTP transport"},
  { file: "src/components/Terminal/useAttachments.ts", anchor: "if (IS_WEB) {", ordinal: 1, cls: "capability-gate", note: "browser reads client clipboard bytes while native shell extracts OS paths" },
  { file: "src/components/Terminal/useAttachments.ts", anchor: "if (!IS_WEB && (files.length === 0 || files.some((file, index) => file.name !== names[index]))) {", ordinal: 1, cls: "capability-gate", note: "only the native shell can recover original pasteboard file paths for nameless clipboard files" },
  { file: "src/components/Terminal/tabPanel/ChangeDetail.tsx", anchor: '{ label: t("Open file"), icon: <ExternalLink size={14} />, disabled: IS_WEB || !target || deleted, title: IS_WEB ? t("Opening files in the OS is available only in the desktop app") : undefined, onClick: () => perform("open_folder") },', ordinal: 1, cls: "capability-gate", note: "browser mirror cannot open a file in the host OS" },
  { file: "src/components/Terminal/tabPanel/ChangeDetail.tsx", anchor: '{ label: t("Show in Explorer/Finder"), icon: <FolderOpen size={14} />, disabled: IS_WEB || !target || deleted, title: IS_WEB ? t("Opening files in the OS is available only in the desktop app") : undefined, onClick: () => perform("reveal_file") },', ordinal: 1, cls: "capability-gate", note: "browser mirror cannot reveal a file in the host OS" },
  { file: "src/App.tsx", anchor: "if (IS_WEB || !(\"__TAURI_INTERNALS__\" in window)) return;", ordinal: 1, cls: "capability-gate", note: "frontend-ready generation handshake belongs only to the native shell with its runtime present" },
  { file: "src/App.tsx", anchor: "pageSnapshot: IS_WEB ? { workspaces: state.workspaces, tabs: state.tabs, active_workspace_id: state.active_workspace_id } : undefined,", ordinal: 1, cls: "platform-adaptation", note: "The browser page restores its own persisted route independently of desktop selection" },
  { file: "src/App.tsx", anchor: 'if (IS_WEB && !configLoading) void emitFeatureUsed(localJson, "web_ui_opened");', ordinal: 1, cls: "platform-adaptation", note: "usage analytics records which client opened; only the web UI emits web_ui_opened" },
  { file: "src/components/Terminal/sessionBindingApi.ts", anchor: "if (IS_WEB) {", ordinal: 1, cls: "transport-shim", note: "session rebind uses the web bridge mapping vs authenticated native daemon fetch" },
  { file: "src/components/Sidebar/Sidebar.tsx", anchor: "if (IS_WEB) {", ordinal: 1, cls: "platform-adaptation", note: "web folder-picker modal vs native Tauri dialog" },
  { file: "src/components/Sidebar/Sidebar.tsx", anchor: "if (IS_WEB) {", ordinal: 2, cls: "platform-adaptation", note: "web folder-picker modal vs native Tauri dialog (new workspace)" },
  { file: "src/lib/messengers/telegramBridgeStore.ts", anchor: "if (IS_WEB) return {};", ordinal: 1, cls: "transport-shim", note: "Telegram bridge API base: the browser mirror talks to its own daemon; only the desktop reads the configured API address" },
  { file: "src/components/Terminal/composerFiles.ts", anchor: "if (!IS_WEB) {", ordinal: 1, cls: "platform-adaptation", note: "browser DOM drag/drop vs native Tauri webview drag/drop" },
  { file: "src/components/Terminal/composerFiles.ts", anchor: "if (files || (IS_WEB && acceptsFileDropPreview(e.dataTransfer))) e.preventDefault();", ordinal: 1, cls: "platform-adaptation", note: "mobile/web browsers can advertise drop preview types before dragover files materialize" },
  { file: "src/components/Terminal/composerFiles.ts", anchor: "return { dragOver: dragOver && IS_WEB, handlers };", ordinal: 1, cls: "platform-adaptation", note: "Native drop highlighting follows the host event lifecycle; browser highlighting follows DOM events" },
  { file: "src/components/Terminal/terminalOwnership.ts", anchor: "const isWeb = args.isWeb ?? IS_WEB;", ordinal: 1, cls: "capability-gate", note: "background-tab PTY suspension only applies where tabs can background (web)" },
  { file: "src/components/Terminal/voice/audio.ts", anchor: "!IS_WEB &&", ordinal: 1, cls: "platform-adaptation", note: "native macOS/iOS codec preference vs web codec order" },
  { file: "src/components/Terminal/voice/useVoiceRecorder.ts", anchor: "retainStreamRef.current = !options && IS_WEB;", ordinal: 1, cls: "platform-adaptation", note: "Browser microphone grant survives composer recordings; native selected-device capture retains its own lifecycle" },
  { file: "src/components/Terminal/voice/useVoiceRecorder.ts", anchor: "IS_WEB", ordinal: 1, cls: "platform-adaptation", note: "different mic-unavailable guidance text per host" },
  { file: "src/components/Terminal/voice/useVoiceRecorder.ts", anchor: "if (IS_WEB && \"permissions\" in navigator && typeof navigator.permissions?.query === \"function\") {", ordinal: 1, cls: "platform-adaptation", note: "Permissions API gate only reliable in browsers (native WKWebView misreports)" },
  { file: "src/components/Terminal/voice/useLocalRecordingCapture.ts", anchor: "isDesktop: !IS_WEB,", ordinal: 1, cls: "capability-gate", note: "LARK receiver capture exists only where the desktop host owns the native input device" },
  { file: "src/components/Terminal/voice/useLocalRecordingCapture.ts", anchor: "isDesktop: !IS_WEB,", ordinal: 2, cls: "capability-gate", note: "same native-device gate when the capture runtime is refreshed each render" },
  { file: "src/components/Titlebar/Titlebar.tsx", anchor: "const phone = narrow && IS_WEB;", ordinal: 1, cls: "platform-adaptation", note: "phone titlebar compact dropdown applies only to narrow mobile web viewports" },
  { file: "src/components/Apps/workspaceAppNativeWindows.ts", anchor: 'return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;', ordinal: 1, cls: "capability-gate", note: "native detached OS windows exist only in the Tauri desktop shell; web uses floating overlay mode" },
  { file: "src/components/Apps/appSurfaceFaults.ts", anchor: 'return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;', ordinal: 1, cls: "capability-gate", note: "app-frame renderer crash events come only from the native desktop host; the browser has no such signal" },
  { file: "src/lib/appFrameAdmission.ts", anchor: "return nativeShellOverride ?? !IS_WEB;", ordinal: 1, cls: "capability-gate", note: "only the native shell's navigation guard must admit an app frame origin; the browser mounts frames directly" },
  { file: "src/components/Terminal/liveTranscriptBridge.ts", anchor: 'return Boolean(detachedBusOverride) || (typeof window !== "undefined" && "__TAURI_INTERNALS__" in window);', ordinal: 1, cls: "capability-gate", note: "cross-window Tauri event bus for detached Live Transcript app windows exists only in the Tauri desktop shell; web runs in-process" },
  { file: "src/components/Extensions/GlancePopover.tsx", anchor: 'const localDesktop = !IS_WEB && classifyTabTarget(ctx?.tabId).kind === "local" && !relayTarget();', ordinal: 1, cls: "capability-gate", note: "local microphone recording trigger status and connect controls apply only in the native desktop shell on a local tab" },
  { file: "src/lib/transport/dictation.ts", anchor: "if (IS_WEB && !window.isSecureContext) return SECURE_OWNER_REASON;", ordinal: 1, cls: "capability-gate", note: "web microphone dictation requires a secure context" },
  { file: "src/lib/transport/dictation.ts", anchor: "if (!token || (IS_WEB && (!window.isSecureContext || window.location.origin !== origin))) {", ordinal: 1, cls: "capability-gate", note: "web dictation audio requires a secure same-origin page; local host handles remote Mesh peer dictation" },
  { file: "src/lib/transport/liveTranscript.ts", anchor: "return !relayTarget() && (!IS_WEB || window.isSecureContext);", ordinal: 1, cls: "capability-gate", note: "Live Transcript capture is offered only on the native host or a secure web context" },
  { file: "src/lib/transport/liveTranscriptCapture.ts", anchor: "if (!token || relayTarget() || (IS_WEB && (!window.isSecureContext || window.location.origin !== origin))) {", ordinal: 1, cls: "capability-gate", note: "web Live Transcript audio needs a secure same-origin page; relayed and tokenless sessions stay off" },
  { file: "src/components/Titlebar/Titlebar.tsx", anchor: "className={`ct-titlebar flex min-w-0 items-center select-none shrink-0 ${IS_WEB ? \"relative z-50 max-sm:min-h-[calc(44px+var(--ct-safe-top,0px))]\" : \"\"} ${phone ? \"ct-titlebar--phone\" : \"\"} ${narrow ? \"ct-titlebar--narrow\" : \"\"}`}", ordinal: 1, cls: "platform-adaptation", note: "mobile web titlebar safe-area min-height, phone dropdown styling, and stacking above the drawer; native chrome has fixed height" },
  { file: "src/hooks/useAppNotices.ts", anchor: "if (!IS_WEB) return;", ordinal: 1, cls: "platform-adaptation", note: "browser offline and gateway events are web-only" },
  { file: "src/hooks/usePwaSetup.ts", anchor: "if (!IS_WEB) return;", ordinal: 1, cls: "platform-adaptation", note: "service worker registration is web-only" },
  { file: "src/hooks/usePwaSetup.ts", anchor: "if (!IS_WEB || isStandalone()) return;", ordinal: 1, cls: "platform-adaptation", note: "PWA install offer is web-only" },
  { file: "src/lib/serviceWorkerRegistration.ts", anchor: "if (DEV_BUILD || !IS_WEB || !(\"serviceWorker\" in navigator)) return;", ordinal: 1, cls: "platform-adaptation", note: "service worker registration is restricted to production web builds" },
  { file: "src/lib/hostBridge.ts", anchor: "if (!IS_WEB) return true;", ordinal: 1, cls: "capability-gate", note: "host bridge calls (plugin tab menu, Telegram thread state) need a host: always in Tauri, only with an authenticated web session" },
  { file: "src/components/Terminal/composerAttachmentHandoff.ts", anchor: "relayPeerId: () => (IS_WEB ? relayTarget()?.id ?? null : null),", ordinal: 1, cls: "platform-adaptation", note: "only the web mirror has a relay peer view; the desktop app addresses remote tabs by composite mesh ids" },
  { file: "src/components/WebGate/WebGate.tsx", anchor: "const [state, setState] = useState<GateState>(IS_WEB ? \"checking\" : \"ready\");", ordinal: 1, cls: "platform-adaptation", note: "token auth gate only exists for the browser entry point" },
  { file: "src/components/WebGate/WebGate.tsx", anchor: "if (!IS_WEB) return;", ordinal: 1, cls: "platform-adaptation", note: "URL-fragment token consumption only applies to a browser tab" },
  { file: "src/components/Terminal/ChatComposer.composition.harness.ts", anchor: "(win as unknown as { __TAURI_INTERNALS__: object }).__TAURI_INTERNALS__ = {};", ordinal: 1, cls: "platform-adaptation", note: "test harness plants the Tauri runtime marker so bridge resolves IS_WEB=false and unmocked invokes fail loudly" },
  { file: "src/components/billing/freeLimitHarness.tsx", anchor: "(window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {};", ordinal: 1, cls: "platform-adaptation", note: "free-limit test harness plants the Tauri runtime marker so the app mounts on the native path" },
  { file: "src/hooks/useKeyboardInset.ts", anchor: "if (!IS_WEB || typeof window === \"undefined\" || !window.visualViewport) {", ordinal: 1, cls: "platform-adaptation", note: "soft-keyboard viewport inset only applies to mobile browsers" },
  { file: "src/hooks/useTouchOptimizedUi.ts", anchor: "if (!IS_WEB || typeof window === \"undefined\") return false;", ordinal: 1, cls: "platform-adaptation", note: "touch-optimized UI only reachable via the web mirror" },
  { file: "src/hooks/useTouchOptimizedUi.ts", anchor: "IS_WEB,", ordinal: 1, cls: "platform-adaptation", note: "touch-optimized UI media query only applies to the web mirror" },
  { file: "src/lib/aiHelperSpawn.ts", anchor: "if (IS_WEB) return webFetch(AI_HELPER_SPAWN_PATH, init);", ordinal: 1, cls: "transport-shim", note: "AI helper spawn via webFetch vs native fetch" },
  { file: "src/lib/stateCache.ts", anchor: "if (!IS_WEB) return null;", ordinal: 1, cls: "capability-gate", note: "boot snapshot cache only meaningful where a network round-trip exists (web)" },
  { file: "src/lib/lifecycle.ts", anchor: "if (!IS_WEB) return () => {};", ordinal: 1, cls: "capability-gate", note: "visibility/pageshow/online wake resync is web-only (native webview inert)" },
  { file: "src/lib/frontendCacheRecords.ts", anchor: "const isWeb = typeof window !== \"undefined\" && !(\"__TAURI_INTERNALS__\" in window);", ordinal: 1, cls: "capability-gate", note: "Frontend cache records use browser IndexedDB only outside the native shell" },
  { file: "src/store/multiplexer/index.tsx", anchor: "const writeGateRef = useRef<WriteGate>(createWriteGate(IS_WEB));", ordinal: 1, cls: "capability-gate", note: "Web mux writes wait for cache discovery or server reconciliation" },
  { file: "src/store/multiplexer/index.tsx", anchor: "if (!IS_WEB) return;", ordinal: 1, cls: "capability-gate", note: "Browser cache hydration is web-only" },
  { file: "src/store/multiplexer/index.tsx", anchor: "return IS_WEB && loadCachedStateSync() !== null;", ordinal: 1, cls: "capability-gate", note: "cache-hydrated-at-boot detection is web-only (native has no cache path)" },
  { file: "src/store/multiplexer/initialState.ts", anchor: "if (!IS_WEB) return empty;", ordinal: 1, cls: "capability-gate", note: "lazy-init hydration from the boot snapshot cache is web-only" },
  { file: "src/store/multiplexer/index.tsx", anchor: "if (!IS_WEB || !cacheReady) return;", ordinal: 1, cls: "capability-gate", note: "persist boot snapshot cache only where it can ever be read back (web)" },
  { file: "src/store/multiplexer/index.tsx", anchor: "const hydratedAtBoot = IS_WEB && stateRef.current.generation === HYDRATED_GENERATION;", ordinal: 1, cls: "capability-gate", note: "cache-hydrated-at-boot detection is web-only (native has no cache path)" },
  { file: "src/store/multiplexer/index.tsx", anchor: "} else if (IS_WEB) {", ordinal: 1, cls: "capability-gate", note: "IndexedDB fallback hydration for the boot cache is web-only" },
  { file: "src/store/multiplexer/index.tsx", anchor: "if (IS_WEB && !wasReconciled) window.dispatchEvent(new Event(\"codeterm-cache-reconciled\"));", ordinal: 1, cls: "capability-gate", note: "cache-reconciled signal only fires where the boot cache exists (web)" },
  { file: "src/components/Apps/nativeSurface/nativeSurfaceIpc.ts", anchor: 'return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;', ordinal: 1, cls: "capability-gate", note: "native app surfaces (child webviews) exist only in the Tauri desktop shell; the web client keeps the iframe backend" },
  { file: "src/components/Apps/workspaceAppBridgeModel.ts", anchor: 'isDesktop: typeof window !== "undefined" && "__TAURI_INTERNALS__" in window,', ordinal: 1, cls: "platform-adaptation", note: "desktop webviews need window.open for mailto/tel from app frames while browsers use native anchors to avoid an empty tab" },
  { file: "src/components/Apps/remoteAppFrameModel.ts", anchor: "const isWeb = input?.isWeb ?? IS_WEB;", ordinal: 1, cls: "transport-shim", note: "remote non-loopback web clients frame workspace apps via same-host ticketed /app-frames/ paths instead of loopback *.localhost sites" },
  { file: "src/lib/pluginDocument.ts", anchor: 'const isDesktop = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;', ordinal: 1, cls: "platform-adaptation", note: "desktop webviews need window.open for mailto/tel from plugin frames while browsers use native anchors to avoid an empty tab" },
  { file: "src/i18n/index.ts", anchor: 'if (typeof window !== "undefined" && "__TAURI_INTERNALS__" in window) {', ordinal: 1, cls: "capability-gate", note: "native desktop queries OS locale via Tauri command while browsers read navigator.languages" },
];

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const SRC = path.join(ROOT, "src");
const FORK_RE = /\bIS_WEB\b|\bisTauriEnv\b|__TAURI_INTERNALS__/;

function walk(dir: string, out: string[]): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(full, out);
    } else if (/\.(ts|tsx)$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

function redact(content: string): string {
  const blank = (m: string) => m.replace(/[^\n]/g, " ");
  let redacted = content.replace(/import\b[^;]*;/g, blank);
  redacted = redacted.replace(/export\s*\{[^}]*\}\s*;/g, blank);
  redacted = redacted.replace(/export const IS_WEB[^;]*;/g, blank);
  return redacted;
}

function forkKey(file: string, anchor: string, ordinal: number): string {
  return `${file}:${anchor.trim().replace(/\s+/g, " ")}:${ordinal}`;
}

function scanForkSites(): Set<string> {
  const sites = new Set<string>();
  for (const file of walk(SRC, [])) {
    const content = fs.readFileSync(file, "utf8");
    const lines = redact(content).split("\n");
    const anchors = new Map<string, number>();
    lines.forEach((line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      if (trimmed.startsWith("//") || trimmed.startsWith("/*") || trimmed.startsWith("*")) return;
      if (FORK_RE.test(line)) {
        const anchor = line.trim().replace(/\s+/g, " ");
        const ordinal = (anchors.get(anchor) ?? 0) + 1;
        anchors.set(anchor, ordinal);
        sites.add(forkKey(path.relative(ROOT, file).split(path.sep).join("/"), anchor, ordinal));
      }
    });
  }
  return sites;
}

let passed = 0;
let failed = 0;

function assert(label: string, cond: boolean) {
  if (cond) {
    console.log(`  ✓ ${label}`);
    passed++;
  } else {
    console.error(`  ✗ ${label}`);
    failed++;
  }
}

console.log("webForks fork inventory:");

const scanned = scanForkSites();
const declared = new Set(INVENTORY.map((s) => forkKey(s.file, s.anchor, s.ordinal)));

assert(`inventory has ${INVENTORY.length} entries with unique fork anchors`, declared.size === INVENTORY.length);

const unlisted = [...scanned].filter((k) => !declared.has(k)).sort();
assert(
  unlisted.length === 0
    ? "no unlisted fork sites found in src/"
    : `unlisted fork site(s) found (must be added to INVENTORY with a class): ${unlisted.join(", ")}`,
  unlisted.length === 0,
);

const stale = [...declared].filter((k) => !scanned.has(k)).sort();
assert(
  stale.length === 0
    ? "no stale inventory entries (every declared site still exists in src/)"
    : `stale inventory entries (site moved/removed — update INVENTORY): ${stale.join(", ")}`,
  stale.length === 0,
);

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) throw new Error(`${failed} test(s) failed`);
