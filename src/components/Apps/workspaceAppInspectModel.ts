import { DOMIOS_APP_PROTOCOL } from "./workspaceAppBridgeModel";

export type InspectClientKind = "desktop" | "web";

export interface InspectBounds {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface InspectFolded {
  count: number;
  expand: string;
}

export interface InspectNode {
  role: string;
  name?: string;
  value?: string;
  states?: string[];
  level?: number;
  agent_id?: string;
  bounds?: InspectBounds;
  children?: InspectNode[];
  folded?: InspectFolded;
}

export interface InspectWarning {
  kind: string;
  role: string;
  agent_id?: string;
  bounds?: InspectBounds;
  message: string;
}

export interface InspectViewport {
  width: number;
  height: number;
}

export interface InspectClientInfo {
  frame_id: string;
  kind: InspectClientKind;
  focused: boolean;
  last_active_at: number;
}

export interface WorkspaceAppInspectSnapshot {
  url: string;
  title: string;
  viewport: InspectViewport;
  within: string | null;
  matched: boolean;
  depth: number;
  max_lines: number;
  truncated: boolean;
  total_nodes: number;
  included_nodes: number;
  warnings: InspectWarning[];
  tree: InspectNode[];
  folded?: InspectFolded;
}

export type WorkspaceAppInspectResponse =
  | {
      live: false;
      app_id: string;
      slug?: string | null;
      title?: string;
      reason: "no_live_frame" | "timeout" | "inspect_failed" | string;
      message: string;
    }
  | (WorkspaceAppInspectSnapshot & {
      live: true;
      app_id: string;
      slug?: string | null;
      client: InspectClientInfo;
      outline?: string[];
    });

export interface InspectFrameRegistration {
  frame_id: string;
  client_kind: InspectClientKind;
  focused: boolean;
  last_active_at: number;
}

export interface WorkspaceAppInspectRequestEvent {
  request_id: string;
  app_id: string;
  target_frame_id: string;
  within?: string | null;
  depth?: number;
  max_lines?: number;
  app_target?: string;
}

export interface DomiosInspectMessage {
  protocol: typeof DOMIOS_APP_PROTOCOL;
  type: "domios:inspect";
  requestId: string;
  within: string | null;
  depth: number;
  maxLines: number;
  appTarget: string;
}

export const DEFAULT_INSPECT_DEPTH = 6;
export const MAX_INSPECT_DEPTH = 20;
export const DEFAULT_INSPECT_MAX_LINES = 120;
export const MAX_INSPECT_MAX_LINES = 500;

export function buildDomiosInspectMessage(
  request: WorkspaceAppInspectRequestEvent,
): DomiosInspectMessage {
  const depth = clampRange(request.depth, 1, MAX_INSPECT_DEPTH, DEFAULT_INSPECT_DEPTH);
  const maxLines = clampRange(request.max_lines, 1, MAX_INSPECT_MAX_LINES, DEFAULT_INSPECT_MAX_LINES);
  return {
    protocol: DOMIOS_APP_PROTOCOL,
    type: "domios:inspect",
    requestId: request.request_id,
    within: typeof request.within === "string" && request.within.trim() ? request.within.trim() : null,
    depth,
    maxLines,
    appTarget: request.app_target || request.app_id,
  };
}

function clampRange(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  const n = Math.floor(value);
  if (n < min) return min;
  if (n > max) return max;
  return n;
}

/**
 * Picks the single live frame that should answer an inspect request:
 * 1. Focused desktop frame (most recently active if several).
 * 2. Otherwise the most recently active live frame (desktop preferred on exact tie).
 */
export function selectInspectTargetFrame(
  frames: readonly InspectFrameRegistration[],
): InspectFrameRegistration | null {
  let best: InspectFrameRegistration | null = null;
  for (const candidate of frames) {
    if (!best || compareFramePriority(candidate, best) > 0) {
      best = candidate;
    }
  }
  return best;
}

function compareFramePriority(a: InspectFrameRegistration, b: InspectFrameRegistration): number {
  const aFocusedDesktop = a.client_kind === "desktop" && a.focused ? 1 : 0;
  const bFocusedDesktop = b.client_kind === "desktop" && b.focused ? 1 : 0;
  if (aFocusedDesktop !== bFocusedDesktop) return aFocusedDesktop - bFocusedDesktop;
  if (a.last_active_at !== b.last_active_at) return a.last_active_at - b.last_active_at;
  const aDesktop = a.client_kind === "desktop" ? 1 : 0;
  const bDesktop = b.client_kind === "desktop" ? 1 : 0;
  if (aDesktop !== bDesktop) return aDesktop - bDesktop;
  if (a.frame_id === b.frame_id) return 0;
  return a.frame_id > b.frame_id ? 1 : -1;
}

function formatBounds(bounds?: InspectBounds): string {
  if (!bounds) return "";
  return `[${bounds.x}%,${bounds.y}% ${bounds.w}%x${bounds.h}%]`;
}

function formatNodeLine(node: InspectNode, indent: number): string {
  const parts: string[] = [node.role || "generic"];
  if (node.name) {
    parts.push(JSON.stringify(node.name));
  }
  if (node.value !== undefined) {
    parts.push(node.value === "[redacted]" ? "value=[redacted]" : `value=${JSON.stringify(node.value)}`);
  }
  if (node.agent_id) {
    parts.push(`#${node.agent_id}`);
  }
  const attrs: string[] = [];
  if (typeof node.level === "number" && node.level > 0) {
    attrs.push(`level=${node.level}`);
  }
  if (Array.isArray(node.states)) {
    for (const st of node.states) {
      if (st) attrs.push(st);
    }
  }
  if (attrs.length > 0) {
    parts.push(`[${attrs.join(", ")}]`);
  }
  const boundsText = formatBounds(node.bounds);
  if (boundsText) {
    parts.push(boundsText);
  }
  return `${"  ".repeat(indent)}${parts.join(" ")}`;
}

function appendNodes(nodes: readonly InspectNode[], indent: number, out: string[]): void {
  for (const node of nodes) {
    out.push(formatNodeLine(node, indent));
    if (Array.isArray(node.children) && node.children.length > 0) {
      appendNodes(node.children, indent + 1, out);
    }
    if (node.folded && node.folded.count > 0) {
      const noun = node.folded.count === 1 ? "node" : "nodes";
      out.push(`${"  ".repeat(indent + 1)}... (+${node.folded.count} ${noun}; run: ${node.folded.expand})`);
    }
  }
}

export function formatInspectOutline(response: WorkspaceAppInspectResponse): string[] {
  if (!response.live) {
    return [response.message || `No live frame is currently showing app '${response.app_id}'.`];
  }
  const title = response.title?.trim() || response.slug || response.app_id;
  // i18n-ignore: CLI/agent inspect outline stays English
  const focusLabel = response.client.focused ? "focused" : "unfocused";
  const vp = `${response.viewport.width}x${response.viewport.height}`;
  const scopeSuffix = response.within ? ` [within: ${response.within}]` : "";
  const lines: string[] = [
    `# ${title} (${response.app_id}) — ${response.client.kind}, ${focusLabel}, ${vp}${scopeSuffix}`,
  ];

  if (!response.matched) {
    lines.push(`No node matched --within ${JSON.stringify(response.within ?? "")}.`);
    return lines;
  }

  if (response.tree.length === 0) {
    lines.push("(empty accessibility tree)");
  } else {
    appendNodes(response.tree, 0, lines);
  }

  if (response.folded && response.folded.count > 0) {
    const noun = response.folded.count === 1 ? "node" : "nodes";
    lines.push(`... (+${response.folded.count} ${noun}; run: ${response.folded.expand})`);
  }

  if (Array.isArray(response.warnings) && response.warnings.length > 0) {
    lines.push("");
    lines.push(`Warnings (${response.warnings.length}):`);
    for (const warning of response.warnings) {
      lines.push(`- ${warning.message}`);
    }
  }
  return lines;
}

export interface HostInspectRelayPending {
  appId: string;
  frameId: string;
  generation: number;
}

export interface CreateHostInspectRelayParams {
  appId: string;
  frameId: string;
  getGeneration: () => number;
  postToFrame: (message: DomiosInspectMessage) => boolean;
  submitResult: (payload: {
    request_id: string;
    frame_id: string;
    ok: boolean;
    snapshot?: unknown;
    error?: string;
  }) => Promise<void>;
}

/**
 * Pure coordinator for one mounted Workspace App host bridge:
 * relays targeted `workspace-app-inspect-request` events to its iframe and
 * submits verified `domios:inspect-result` replies back to the daemon.
 */
export function createHostInspectRelay(params: CreateHostInspectRelayParams) {
  const pending = new Map<string, HostInspectRelayPending>();

  return {
    handleRequest(event: WorkspaceAppInspectRequestEvent): boolean {
      if (event.app_id !== params.appId || event.target_frame_id !== params.frameId) {
        return false;
      }
      if (!event.request_id) return false;
      const generation = params.getGeneration();
      const message = buildDomiosInspectMessage(event);
      if (!params.postToFrame(message)) {
        void params
          .submitResult({
            request_id: event.request_id,
            frame_id: params.frameId,
            ok: false,
            error: "frame_unavailable",
          })
          .catch(() => undefined);
        return false;
      }
      pending.set(event.request_id, {
        appId: params.appId,
        frameId: params.frameId,
        generation,
      });
      return true;
    },

    handleFrameResult(data: Record<string, unknown>): boolean {
      const requestId = typeof data.requestId === "string" ? data.requestId : "";
      if (!requestId) return false;
      const entry = pending.get(requestId);
      if (!entry) return false;
      pending.delete(requestId);
      if (entry.generation !== params.getGeneration()) {
        return false;
      }
      const ok = data.ok === true;
      void params
        .submitResult({
          request_id: requestId,
          frame_id: params.frameId,
          ok,
          ...(ok ? { snapshot: data.snapshot } : {}),
          ...(!ok && typeof data.error === "string" ? { error: data.error } : {}),
        })
        .catch(() => undefined);
      return true;
    },

    clear(): void {
      pending.clear();
    },

    pendingCount(): number {
      return pending.size;
    },
  };
}
