import type { CatalogEntry } from "./pluginCatalog";
import type { PluginIconData } from "./PluginIcon";
import { daemonHttpBase, daemonAuthToken } from "../../lib/webApi";

export interface AppConfigShape {
  plugins?: Record<string, { serverUrl?: string; [k: string]: unknown } | undefined>;
  integrations?: {
    secrets?: { backend?: string; default_organization?: string; default_collection?: string };
  };
  agents?: Record<string, unknown>;
  api?: { host?: string; port?: number; token?: string };
  [k: string]: unknown;
}

// Headers depend only on the auth token, so a token keeps the same headers object across calls — callers use it as a stable effect dependency instead of re-firing on every render.
const headersByToken = new Map<string, Record<string, string>>();

export function apiBaseOf(config: AppConfigShape | null): { base: string; headers: Record<string, string> } {
  const api = config?.api;
  const base = daemonHttpBase(api);
  const token = daemonAuthToken(api);
  let headers = headersByToken.get(token);
  if (!headers) {
    headers = { "Content-Type": "application/json" };
    if (token) headers.Authorization = `Bearer ${token}`;
    headersByToken.set(token, headers);
  }
  return { base, headers };
}

// Secret API errors come back either flat ({message}) or nested ({error:{message}}).
export async function readApiError(r: Response, fallback: string): Promise<string> {
  const j = (await r.json().catch(() => null)) as { message?: string; error?: { message?: string } } | null;
  return j?.error?.message ?? j?.message ?? `${fallback} (${r.status})`;
}

export function iconOf(
  entry: Pick<CatalogEntry, "iconSvg" | "iconColor"> & Partial<Pick<CatalogEntry, "id" | "displayName">>,
): PluginIconData {
  return {
    id: entry.id,
    displayName: entry.displayName,
    icon_svg: entry.iconSvg,
    icon_color: entry.iconColor,
  };
}

export function GroupLabel({
  children,
  className,
}: {
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <h3
      className={`m-0 mb-2 text-[13px] font-semibold leading-snug text-[var(--ct-fg)] ${className ?? ""}`.trim()}
    >
      {children}
    </h3>
  );
}
