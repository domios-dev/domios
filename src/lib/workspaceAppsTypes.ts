export type AppScope =
  | { kind: "tab"; tab_id: string }
  | { kind: "team"; team_id: string }
  | { kind: "general" };

export type CoreAppAudience = "managers" | "all";

export interface AppCliSpec {
  command: string;
  entry?: string | null;
  runtime?: string | null;
  help?: string | null;
}

export interface AppEmbedHeightSpec {
  min?: number | null;
  max?: number | null;
  default?: number | null;
}

export interface AppEmbedSpec {
  id: string;
  title: string;
  description?: string | null;
  summary?: string | null;
  route: string;
  params?: Record<string, unknown> | null;
  height?: AppEmbedHeightSpec | null;
  live?: boolean;
  throttle_ms?: number | null;
  open_object?: string | null;
}

export interface AppForkProvenance {
  slug: string;
  revision: number;
  version?: string | null;
  /** Set by the daemon when the bundled app moved past the version this fork recorded. */
  upstream_updated?: boolean;
}

export interface AppImportProvenance {
  file_hash: string;
  exported_by: string;
}

export interface AppSetupSpec {
  command: string;
  args?: string[];
}

export interface DomappSecretAsk {
  name: string;
  purpose?: string | null;
  required?: boolean;
}

export interface DomappImportConsent {
  required: boolean;
  accepted: boolean;
  reasons: string[];
  decision_id?: string | null;
}

export interface DomappImportPreview {
  format: string;
  slug: string;
  resolved_slug: string;
  slug_collision: boolean;
  title: string;
  icon: string;
  description: string;
  protocol_version: number;
  entry: string;
  open_handles?: string[];
  opens?: string[];
  embeds?: AppEmbedSpec[];
  when?: string[];
  cli?: AppCliSpec | null;
  skill?: string | null;
  audience?: CoreAppAudience | null;
  forked_from?: AppForkProvenance | null;
  content_hash: string;
  file_hash: string;
  exported_by: string;
  file_count: number;
  total_bytes: number;
  has_skill_md: boolean;
  skill_md_preview?: string | null;
  setup?: AppSetupSpec | null;
  setup_command?: string | null;
  backend?: AppBackendSpec | null;
  backend_command?: string | null;
  secrets?: DomappSecretAsk[];
  consent: DomappImportConsent;
}

export interface DomappExportResponse {
  slug: string;
  filename: string;
  path?: string | null;
  content_hash: string;
  file_hash: string;
  exported_by: string;
  size_bytes: number;
  file_count: number;
  secrets_stripped?: string[];
  forked_from?: AppForkProvenance | null;
  archive_base64?: string | null;
}

export interface DomappImportResponse {
  saved_app: SavedWorkspaceApp;
  dir: string;
  slug: string;
  requested_slug: string;
  slug_disambiguated: boolean;
  secrets?: DomappSecretAsk[];
  instance?: ActiveAppInstance | null;
}

export interface PluginPermissionSummary {
  category: "network" | "secrets" | "receivers" | "agent_runtime" | "host_io" | string;
  key: string;
  label: string;
  details?: string[];
}

export interface PluginBundledAppPreview {
  slug: string;
  title: string;
  description: string;
  icon: string;
  entry: string;
  has_backend: boolean;
  backend_command?: string | null;
}

export interface DomplImportPreview {
  format: string;
  id: string;
  version: string;
  display_name: string;
  description?: string | null;
  license?: string | null;
  homepage?: string | null;
  entry: string;
  host_api?: number | null;
  min_codeterm?: string | null;
  host_version: string;
  compatible: boolean;
  compatibility_error?: string | null;
  already_installed: boolean;
  installed_version?: string | null;
  requires_reload: boolean;
  unsigned: boolean;
  capabilities?: string[];
  agent_verbs?: string[];
  sensitive_permissions?: PluginPermissionSummary[];
  bundled_apps?: PluginBundledAppPreview[];
  content_hash: string;
  file_hash: string;
  exported_by: string;
  file_count: number;
  total_bytes: number;
  doc_source?: string | null;
  doc_preview?: string | null;
  warnings?: string[];
  consent: DomappImportConsent;
}

export interface DomplExportResponse {
  id: string;
  version: string;
  filename: string;
  path?: string | null;
  content_hash: string;
  file_hash: string;
  exported_by: string;
  size_bytes: number;
  file_count: number;
  archive_base64?: string | null;
}

export interface DomplImportResponse {
  id: string;
  version: string;
  display_name: string;
  path: string;
  content_hash: string;
  file_hash: string;
  exported_by: string;
  reload_required: boolean;
  bundled_apps?: string[];
  agent_verbs?: string[];
}

export type WorkspaceAppSource =
  | { kind: "dir"; path: string; entry?: string }
  | { kind: "url"; url: string; watch_path?: string }
  | { kind: "backend" }
  | { kind: "builtin"; id: string }
  | { kind: "core"; slug: string; entry?: string }
  | { kind: "surface"; plugin_id: string; surface_id: string; tab_id?: string | null };

export const SURFACE_APP_ID_PREFIX = "surface:";

export function isSurfaceWorkspaceApp(
  app: { source?: WorkspaceAppSource | null } | null | undefined,
): boolean {
  return app?.source?.kind === "surface";
}

export function surfaceTabIdFromAppId(appId: string | null | undefined): string | null {
  if (!appId || !appId.startsWith(SURFACE_APP_ID_PREFIX)) return null;
  const tabId = appId.slice(SURFACE_APP_ID_PREFIX.length).trim();
  return tabId.length > 0 ? tabId : null;
}

export function surfaceTabIdOfApp(
  app: { app_id?: string; source?: WorkspaceAppSource | null } | null | undefined,
): string | null {
  if (!app) return null;
  if (app.source?.kind === "surface") {
    const explicit = app.source.tab_id?.trim();
    if (explicit) return explicit;
  }
  return surfaceTabIdFromAppId(app.app_id);
}

export interface AppBackendSpec {
  command: string;
  args?: string[];
  cwd?: string | null;
  env?: Record<string, string>;
  mount?: string;
  health_path?: string | null;
  startup_timeout_ms?: number | null;
}

/** `needs_runtime`: the backend cannot start until a system runtime (Node.js) is installed; see `requirement`. */
export type AppBackendStatus = "starting" | "running" | "exited" | "failed" | "needs_runtime";

/** What a backend needs from the system before it can start. */
export interface AppRuntimeRequirement {
  runtime: "node";
  /** The floor, e.g. "22.14.0". */
  min_version: string;
  /** The version found when it is too old; null when the runtime is missing. */
  found_version?: string | null;
  /** False when this platform has no automatic install path: only the manual route is offered. */
  install_supported: boolean;
}

export interface AppBackendRuntimeInfo {
  status: AppBackendStatus;
  port?: number | null;
  exit_code?: number | null;
  error?: string | null;
  requirement?: AppRuntimeRequirement | null;
}

export interface SavedWorkspaceApp {
  id: string;
  slug: string;
  workspace_id?: string;
  title: string;
  description?: string | null;
  icon?: string | null;
  open_handles?: string[];
  opens?: string[];
  embeds?: AppEmbedSpec[];
  source: WorkspaceAppSource;
  backend?: AppBackendSpec | null;
  protocol_version: number;
  scope?: AppScope;
  bundled_by_team?: string | null;
  bundled_by_plugin?: string | null;
  bundled_by_plugin_name?: string | null;
  core?: boolean;
  audience?: CoreAppAudience | null;
  when?: string[];
  cli?: AppCliSpec | null;
  skill?: string | null;
  forked_from?: AppForkProvenance | null;
  imported_from?: AppImportProvenance | null;
  installed_scopes?: AppScope[];
  created_at: number;
  updated_at: number;
}

export interface ActiveAppInstance {
  app_id: string;
  slug?: string | null;
  workspace_id: string;
  title: string;
  description?: string | null;
  icon?: string | null;
  open_handles?: string[];
  opens?: string[];
  embeds?: AppEmbedSpec[];
  saved: boolean;
  source: WorkspaceAppSource;
  backend?: AppBackendSpec | null;
  backend_runtime?: AppBackendRuntimeInfo | null;
  /** App URL for processes (CLIs, agents); never framed. */
  serve_url: string;
  /** The same app on its own browser site, issued by the daemon; the only URL a frame loads. */
  frame_url: string;
  controller_tab_id: string | null;
  controller_tab_title?: string | null;
  scope?: AppScope;
  bundled_by_team?: string | null;
  bundled_by_plugin?: string | null;
  bundled_by_plugin_name?: string | null;
  core?: boolean;
  audience?: CoreAppAudience | null;
  when?: string[];
  cli?: AppCliSpec | null;
  skill?: string | null;
  forked_from?: AppForkProvenance | null;
  imported_from?: AppImportProvenance | null;
  installed_scopes?: AppScope[];
  revision: number;
  state?: unknown;
  created_at: number;
}

export type AppChannelCatalogState = "ready" | "stale" | "offline" | "missing";

export interface AppChannelCatalogStatus {
  channel: string;
  state: AppChannelCatalogState;
  message?: string | null;
  updated_at_ms?: number | null;
}

export interface AvailableChannelApp {
  slug: string;
  title: string;
  description: string;
  icon: string;
  channel: string;
  plugin_id: string;
  version?: string | null;
  when?: string[];
  opens?: string[];
  audience?: CoreAppAudience | null;
  has_backend: boolean;
  backend_command?: string | null;
  sensitive_permissions?: string[];
  compatible: boolean;
  blocked_reason?: string | null;
  install: string;
}

export interface WorkspaceAppsListResponse {
  active: ActiveAppInstance[];
  saved: SavedWorkspaceApp[];
  available?: AvailableChannelApp[];
  channel_status?: AppChannelCatalogStatus | null;
}

export interface ListAppsFilter {
  workspace_id?: string;
  team_id?: string;
  scope?: "general";
  tab_id?: string;
}

export interface OpenWorkspaceAppRequest {
  workspace_id?: string;
  title: string;
  description?: string;
  icon?: string;
  open_handles?: string[];
  opens?: string[];
  embeds?: AppEmbedSpec[];
  dir?: string;
  url?: string;
  watch_path?: string;
  entry?: string;
  slug?: string;
  save?: boolean;
  scope?: AppScope;
  backend?: AppBackendSpec | null;
}

export interface SaveWorkspaceAppRequest {
  slug?: string;
  title?: string;
  description?: string;
  open_handles?: string[];
  opens?: string[];
  embeds?: AppEmbedSpec[];
  backend?: AppBackendSpec | null;
  watch_path?: string;
}

export interface WorkspaceAppStateResponse {
  app_id: string;
  state: unknown;
  revision: number;
  controller_tab_id: string | null;
  controller_tab_title?: string | null;
}

export interface AppAlreadyRunningConflict {
  error: "app_already_running";
  app_id: string;
  controller_tab_id: string | null;
  controller_tab_title?: string | null;
}

export interface WorkspaceAppsChangedEvent {
  workspace_id?: string;
}

export interface WorkspaceAppUpdatedEvent {
  app_id: string;
  slug?: string | null;
  workspace_id?: string;
  revision: number;
  instance?: ActiveAppInstance;
}

export interface WorkspaceAppMessageEvent {
  delivery_id?: string | null;
  app_id: string;
  workspace_id: string;
  handle?: string | null;
  sender_tab_id?: string | null;
  sender_tab_title?: string | null;
  payload: unknown;
}

export type WorkspaceAppDockZone = "top" | "right" | "bottom" | "bottom-right";
export type WorkspaceAppUndockTarget = "tab" | "floating";

export interface WorkspaceAppPlacementEvent {
  request_id?: string;
  target_host_id?: string | null;
  applied?: boolean;
  action: "dock" | "undock" | "focus";
  app_id: string;
  workspace_id: string;
  zone?: WorkspaceAppDockZone | null;
  target?: WorkspaceAppUndockTarget | null;
  mode?: string | null;
  actor: "agent" | "owner";
  caller_tab_id?: string | null;
  reopen_collapsed?: boolean;
  ts?: number;
  peerId?: string | null;
}

export interface WorkspaceAppPlacementHostPayload {
  host_id: string;
  action: "upsert" | "remove";
  stream_id?: string | null;
}

export interface WorkspaceAppPlacementResultPayload {
  request_id: string;
  host_id: string;
  ok: boolean;
  zone?: WorkspaceAppDockZone | null;
  target?: WorkspaceAppUndockTarget | null;
  mode?: string | null;
  reopened_collapsed?: boolean;
  error?: string | null;
  message?: string | null;
}

export interface WorkspaceAppPlacementResultResponse {
  ok: boolean;
  delivered: boolean;
}

export interface WorkspaceAppOpenLinkEvent {
  delivery_id: string;
  app_id: string;
  workspace_id: string;
  slug: string;
  reused: boolean;
  focus?: boolean;
  handle: string;
  object: string;
  sender_tab_id?: string | null;
  sender_tab_title?: string | null;
  payload: unknown;
  instance: ActiveAppInstance;
}

export interface OpenAppLinkRequest {
  slug: string;
  object: string;
  handle?: string;
  payload?: unknown;
  caller_app_id?: string;
  scope?: AppScope;
  workspace_id?: string;
}

export interface OpenAppLinkSuccess {
  ok: true;
  instance: ActiveAppInstance;
  app_id: string;
  slug: string;
  reused: boolean;
  handle: string;
  object: string;
  delivery_id: string;
}

export interface OpenAppLinkRefusal {
  ok: false;
  error: string;
  message: string;
  install_hint?: string;
}

export type OpenAppLinkResult = OpenAppLinkSuccess | OpenAppLinkRefusal;

export interface WorkspaceAppDropProgressEvent {
  app_id: string;
  drop_id: string;
  phase: string;
  file_index: number;
  file_count: number;
  file_name: string;
  bytes_copied: number;
  total_bytes: number;
  file_bytes_copied: number;
  file_total_bytes: number;
}

export type RevealWorkspaceAppPathResult =
  | { ok: true; path: string }
  | { ok: false; error: string; message: string };

export interface WorkspaceAppDroppedFile {
  path: string;
  name: string;
  size: number;
  mime: string;
}

export type DropWorkspaceAppFilesResult =
  | { ok: true; drop_id: string; files: WorkspaceAppDroppedFile[] }
  | {
      ok: false;
      drop_id?: string;
      error: string;
      message: string;
      total_bytes?: number;
      max_bytes?: number;
    };
export interface AppsIndicator {
  count: number;
  running: number;
}

export interface WorkspaceAppInspectFramePayload {
  frame_id: string;
  action: "upsert" | "remove";
  client_kind?: "desktop" | "web";
  focused?: boolean;
  last_active_at?: number;
}

export interface WorkspaceAppInspectResultPayload {
  request_id: string;
  frame_id: string;
  ok: boolean;
  snapshot?: unknown;
  error?: string;
}

export interface AskWorkspaceAppRegionPayload {
  x: number;
  y: number;
  width: number;
  height: number;
  frame_width: number;
  frame_height: number;
  x_pct: number;
  y_pct: number;
  w_pct: number;
  h_pct: number;
}

export interface AskWorkspaceAppElementPayload {
  role: string;
  name?: string | null;
  agent_id?: string | null;
}

export interface AskWorkspaceAppRequest {
  question: string;
  region: AskWorkspaceAppRegionPayload;
  elements?: AskWorkspaceAppElementPayload[];
  elements_truncated?: number;
  state?: unknown;
  screenshot_path?: string | null;
  target_tab_id?: string | null;
  use_general?: boolean;
}

export interface AskWorkspaceAppResponse {
  ok: boolean;
  app_id: string;
  target_tab_id: string;
  delivery: "written" | "pending" | "unconfirmed" | string;
  delivery_id?: string | null;
}

export interface WorkspaceAppsClient {
  list(filter?: string | ListAppsFilter): Promise<WorkspaceAppsListResponse>;
  open(req: OpenWorkspaceAppRequest): Promise<ActiveAppInstance>;
  launch(slug: string, scope?: AppScope, workspaceId?: string): Promise<ActiveAppInstance>;
  install(
    slug: string,
    scope?: AppScope,
    options?: { acceptConsent?: boolean },
  ): Promise<SavedWorkspaceApp | void>;
  uninstall(slug: string, scope: AppScope): Promise<SavedWorkspaceApp | void>;
  save(appId: string, req?: SaveWorkspaceAppRequest): Promise<ActiveAppInstance>;
  ask?(appId: string, req: AskWorkspaceAppRequest): Promise<AskWorkspaceAppResponse>;
  bind(appId: string, controllerTabId: string | null, scope?: AppScope): Promise<ActiveAppInstance>;
  setHandles(appId: string, openHandles: string[]): Promise<ActiveAppInstance>;
  post(appId: string, payload: unknown, handle?: string): Promise<void>;
  setState(appId: string, state: unknown): Promise<void>;
  getState(appId: string): Promise<WorkspaceAppStateResponse>;
  reload(appId: string): Promise<ActiveAppInstance>;
  dock?(appId: string, zone: WorkspaceAppDockZone): Promise<WorkspaceAppPlacementEvent>;
  undock?(appId: string, target?: WorkspaceAppUndockTarget): Promise<WorkspaceAppPlacementEvent>;
  focus?(appId: string): Promise<WorkspaceAppPlacementEvent>;
  close(appId: string): Promise<void>;
  deleteSaved(slug: string): Promise<void>;
  fork?(slug: string): Promise<unknown>;
  unfork?(slug: string): Promise<SavedWorkspaceApp>;
  exportDomapp?(slug: string): Promise<{ blob: Blob; filename: string }>;
  previewDomappImport?(
    file: File | Blob,
    options?: { slug?: string; scope?: AppScope; workspaceId?: string },
  ): Promise<DomappImportPreview>;
  importDomapp?(
    file: File | Blob,
    options?: { slug?: string; scope?: AppScope; workspaceId?: string; launch?: boolean; decisionId?: string },
  ): Promise<DomappImportResponse>;
  revealPath?(appId: string, path: string): Promise<RevealWorkspaceAppPathResult>;
  openLink?(req: OpenAppLinkRequest): Promise<OpenAppLinkResult>;
  dropFiles?(
    appId: string,
    paths: string[],
    options?: { dropId?: string; maxBytes?: number },
  ): Promise<DropWorkspaceAppFilesResult>;
  updateInspectFrame?(appId: string, payload: WorkspaceAppInspectFramePayload): Promise<void>;
  submitInspectResult?(appId: string, payload: WorkspaceAppInspectResultPayload): Promise<void>;
  updatePlacementHost?(payload: WorkspaceAppPlacementHostPayload): Promise<void>;
  submitPlacementResult?(
    appId: string,
    payload: WorkspaceAppPlacementResultPayload,
  ): Promise<WorkspaceAppPlacementResultResponse | void>;
  /**
   * Local origin (issued by the daemon) under which `peerId`'s remote app `appId` is shown.
   * With `frameId`, the daemon keeps that site up until {@link releaseLocalOrigin}.
   */
  localOrigin(peerId: string, appId: string, frameId?: string): Promise<string>;
  releaseLocalOrigin?(peerId: string, appId: string, frameId: string): Promise<void>;
  /**
   * Mints or renews in place a same-host ticketed remote frame (`/app-frames/<ticket>/...`)
   * for web clients that are not on the daemon's machine.
   */
  requestRemoteFrame?(appId: string, req?: RemoteAppFrameRequest): Promise<RemoteAppFrameResponse>;
  revokeRemoteFrame?(appId: string, ticket: string): Promise<void>;
}

export interface RemoteAppFrameRequest {
  peer_id?: string | null;
  ticket?: string | null;
  entry?: string | null;
}

export interface RemoteAppFrameResponse {
  ticket: string;
  url: string;
  base_url: string;
  expires_at: number;
  ttl_ms: number;
  nonce: string;
}

export type WorkspaceAppsClientOverride =
  | Partial<WorkspaceAppsClient>
  | ((peerId: string | null) => Partial<WorkspaceAppsClient> | null | undefined);

export interface WorkspaceAppsSnapshot {
  active: ActiveAppInstance[];
  saved: SavedWorkspaceApp[];
  loading: boolean;
  loaded: boolean;
  error: string | null;
}

export interface WorkspaceAppsSelection {
  activeAppId: string | null;
  activeAppWorkspaceId: string | null;
  activeAppPeerId?: string | null;
}
