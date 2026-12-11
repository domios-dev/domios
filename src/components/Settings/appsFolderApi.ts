import { daemonTransportForPeer } from "../../lib/daemonBootstrap";
import { localFetch } from "../../lib/webApi";
import {
  parseAppsRootError,
  parseAppsRootStatus,
  type AppsRootStatus,
  type DeletePreviousAppsRootResponse,
  type MoveAppsRootResponse,
} from "./appsFolderModel";

export interface AppsFolderApi {
  getStatus(): Promise<AppsRootStatus | null>;
  moveRoot(path: string | null): Promise<MoveAppsRootResponse>;
  deletePrevious(): Promise<DeletePreviousAppsRootResponse>;
}

async function decodeResponse<T>(response: Response): Promise<T> {
  const text = await response.text();
  if (response.ok) {
    return (text ? JSON.parse(text) : {}) as T;
  }
  let parsed: unknown = text;
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {
    // Preserve raw text when server did not return JSON.
  }
  const err = parseAppsRootError(parsed);
  throw new Error(err.message);
}

export function createAppsFolderApi(peerId?: string): AppsFolderApi {
  const request = (path: string, init: RequestInit = {}) =>
    peerId
      ? daemonTransportForPeer(peerId).request!(path, init)
      : localFetch(path, init);

  return {
    async getStatus() {
      const response = await request("/api/apps/root");
      if (!response.ok) return null;
      const body: unknown = await response.json().catch(() => null);
      return parseAppsRootStatus(body);
    },
    async moveRoot(path: string | null) {
      const response = await request("/api/apps/root", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path }),
      });
      return decodeResponse<MoveAppsRootResponse>(response);
    },
    async deletePrevious() {
      const response = await request("/api/apps/root/previous", {
        method: "DELETE",
      });
      return decodeResponse<DeletePreviousAppsRootResponse>(response);
    },
  };
}
