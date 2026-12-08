import { describe, expect, it } from "vitest";
import type { WorkspaceAppSource } from "../../lib/workspaceAppsTypes";
import { resolveWorkspaceAppIframeUrl } from "./workspaceAppBridgeModel";

const OWNER = "http://127.0.0.1:49999";
const LOCAL = "http://127.0.0.1:54321";
const MESH = `${LOCAL}/mesh-apps/peer-a/app_1`;

// [label, source, owner serve_url, expected remote serve URL (null = nothing to frame)]
const TABLE: Array<[string, WorkspaceAppSource, string, string | null]> = [
  ["dir with entry", { kind: "dir", path: "/w", entry: "dist/index.html" }, `${OWNER}/apps/app_1/dist/index.html`, `${MESH}/dist/index.html`],
  ["dir without entry", { kind: "dir", path: "/w" }, `${OWNER}/apps/app_1/`, `${MESH}/index.html`],
  ["core", { kind: "core", slug: "canvas", entry: "index.html" }, `${OWNER}/apps/app_1/index.html`, `${MESH}/index.html`],
  ["core nested entry", { kind: "core", slug: "canvas", entry: "ui/main.html" }, `${OWNER}/apps/app_1/ui/main.html?b=1#x`, `${MESH}/ui/main.html?b=1#x`],
  ["core bare mount", { kind: "core", slug: "canvas" }, `${OWNER}/apps/app_1/`, `${MESH}/index.html`],
  ["builtin", { kind: "builtin", id: "files" }, `${OWNER}/apps/app_1/index.html`, `${MESH}/index.html`],
  ["backend root", { kind: "backend" }, `${OWNER}/apps/app_1/`, `${MESH}/`],
  ["backend path", { kind: "backend" }, `${OWNER}/apps/app_1/board?id=2`, `${MESH}/board?id=2`],
  ["url", { kind: "url", url: "http://127.0.0.1:5173/editor?mode=3d" }, "http://127.0.0.1:5173/editor?mode=3d", `${MESH}/editor?mode=3d`],
  ["url root", { kind: "url", url: "http://127.0.0.1:5173/" }, "http://127.0.0.1:5173/", `${MESH}/`],
  ["surface", { kind: "surface", plugin_id: "p", surface_id: "s" }, "", null],
];

describe("workspace app serve URL by source kind", () => {
  it.each(TABLE)("%s: local keeps the owner URL, remote maps to the mesh mount", (_label, source, serveUrl, remote) => {
    const app = { app_id: "app_1", source, serve_url: serveUrl, frame_url: serveUrl, revision: 1 };
    expect(resolveWorkspaceAppIframeUrl(app, null, LOCAL)?.frameUrl ?? "").toBe(serveUrl);
    expect(resolveWorkspaceAppIframeUrl(app, "peer-a", LOCAL)?.frameUrl ?? null).toBe(remote);
  });
});
