import { t } from "@codeterm/chat-core";
import type { ChatBlockStatus } from "./ChatBlockFrame";

export type BridgePhase = "connected" | "connecting" | "failing" | "disconnected";

/** How a bridge is connected in place; a QR or pairing step joins this union when a bridge needs one. */
export interface TokenConnectMethod {
  kind: "token";
  label: string;
  placeholder: string;
  help: string;
}

/** Facts the host reports about one messenger bridge; the block derives everything it shows from these. */
export interface BridgeConnectInfo {
  id: string;
  name: string;
  description: string;
  phase: BridgePhase;
  /** Who the bridge acts as, e.g. "bot 123456789"; null when unknown. */
  identity?: string | null;
  tokenStored: boolean;
  error?: string | null;
  method: TokenConnectMethod;
}

export type ConnectBlockState =
  | { kind: "loading" }
  | { kind: "unavailable"; message: string }
  | { kind: "unsupported" }
  | { kind: "ready"; bridge: BridgeConnectInfo };

const BRIDGE_ID = /^[a-z][a-z0-9-]{0,31}$/;

export function parseBridgeId(argument: string): string | null {
  const id = argument.trim();
  return BRIDGE_ID.test(id) ? id : null;
}

export function connectStatus(phase: BridgePhase): ChatBlockStatus {
  switch (phase) {
    case "connected":
      return { label: t("Connected"), tone: "ok" };
    case "connecting":
      return { label: t("Connecting"), tone: "accent" };
    case "failing":
      return { label: t("Not responding"), tone: "warn" };
    case "disconnected":
      return { label: t("Not connected"), tone: "muted" };
  }
}

/** Whether the token field shows: always without a stored token, otherwise only when the user asks to replace it. */
export function needsTokenEntry(bridge: BridgeConnectInfo, replacing: boolean): boolean {
  return bridge.phase !== "connected" && (!bridge.tokenStored || replacing);
}

/** The in-place result line after Connect, judged against the state the host reports afterwards. */
export function connectResult(after: ConnectBlockState): string {
  if (after.kind !== "ready") return t("Connect finished, but the bridge state is unknown. Open Messengers settings to check.");
  const { bridge } = after;
  switch (bridge.phase) {
    case "connected":
      return bridge.identity ? t("Connected as {identity}.", { identity: bridge.identity }) : t("Connected.");
    case "connecting":
      return t("Started. Waiting for {name} to answer.", { name: bridge.name });
    case "failing":
      return bridge.error
        ? t("Started, but {name} is not answering: {error}", { name: bridge.name, error: bridge.error })
        : t("Started, but {name} is not answering.", { name: bridge.name });
    case "disconnected":
      return t("{name} did not start. Check the token and try again.", { name: bridge.name });
  }
}
