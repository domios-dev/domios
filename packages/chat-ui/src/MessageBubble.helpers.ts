import type {
  ChatOrigin,
  NormalizedChatMessage as ChatMessage,
} from "@codeterm/chat-core";
import { automationOrigin, shortTabRef, msg } from "@codeterm/chat-core";
import { t } from "@codeterm/chat-core";
type StructuredInboundKind = NonNullable<ChatMessage["inboundKind"]>;

export const INBOUND_KIND_LABELS: Record<StructuredInboundKind, string> = {
  tab: msg("tab"),
  report: msg("report"),
  reminder: msg("reminder"),
  system: msg("system"),
  mesh: msg("mesh"),
  // i18n-ignore: proper messaging service brand name
  telegram: "telegram",
  pebble: msg("pebble"),
  plugin: msg("plugin"),
  app: msg("app"),
};

export interface StructuredInbound {
  origin: ChatOrigin;
  kind: StructuredInboundKind;
}

export function structuredInboundFromMessage(message: ChatMessage): StructuredInbound | null {
  const fromLabel = message.fromLabel?.trim();
  const fromTab = shortTabRef(message.fromTab);
  const automation = automationOrigin({
    from: message.inboundKind,
    context: message.fromContext ?? undefined,
    label: fromLabel,
    tab: fromTab,
    model: message.fromModel,
    purpose: message.fromPurpose ?? undefined,
  });
  if (automation) return { kind: message.inboundKind ?? "tab", origin: automation };
  if (message.inboundKind === "system") {
    return { kind: "system", origin: { kind: "system", ...(message.fromContext ? { context: message.fromContext } : {}) } };
  }
  if ((message.inboundKind as string | undefined) === "cli") {
    return { kind: "system", origin: { kind: "system", context: "CLI" } };
  }
  if (message.inboundKind === "plugin" || message.fromPlugin) {
    const pluginId = message.fromPlugin?.trim();
    if (pluginId) {
      return {
        kind: "plugin",
        origin: {
          kind: "plugin",
          pluginId,
          name: fromLabel,
          iconSvg: message.pluginIconSvg,
        },
      };
    }
    if (message.inboundKind === "plugin") return null;
  }
  if (message.inboundKind === "pebble") {
    return { kind: "pebble", origin: { kind: "pebble" } };
  }
  if (message.inboundKind === "app") {
    const title = fromLabel || t("App");
    return {
      kind: "app",
      origin: {
        kind: "app",
        ...(message.fromContext ? { context: message.fromContext } : {}),
        appId: "",
        title,
      },
    };
  }
  if (!fromLabel && !fromTab) return null;
  const kind = message.inboundKind ?? (message.fromMesh ? "mesh" : "tab");
  const title = kind === "mesh" && message.fromMesh
    ? `${fromLabel}@${message.fromMesh}`
    : fromLabel;
  return {
    kind,
    origin: {
      kind: "tab",
      title: title ?? "",
      tabIdShort: fromTab,
      model: message.fromModel,
      mesh: kind === "mesh" ? undefined : message.fromMesh,
      report: kind === "report",
    },
  };
}

function hasRenderableValue(value: unknown): boolean {
  if (value == null) return false;
  if (typeof value === "string") return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === "object") return Object.keys(value).length > 0;
  return true;
}

function hasRenderableText(value: string | undefined): boolean {
  return typeof value === "string" && value.trim().length > 0;
}

export function isRenderableMessage(message: ChatMessage): boolean {
  if (message.inboundKind === "system" && message.fromContext === "checklist") return false;
  if (message.type === "tool_call") {
    return (
      hasRenderableText(message.content) ||
      hasRenderableText(message.toolName) ||
      hasRenderableText(message.toolArgs) ||
      hasRenderableText(message.toolSummary) ||
      hasRenderableText(message.toolDetail) ||
      hasRenderableText(message.toolResult) ||
      hasRenderableValue(message.toolInput) ||
      hasRenderableValue(message.toolEdits) ||
      Boolean(message.interactive?.length)
    );
  }

  if (message.type === "tool_result") {
    return hasRenderableText(message.content) || hasRenderableText(message.toolResult);
  }

  return true;
}

export function hasMeaningfulToolResult(content: string): boolean {
  return content
    .split("\n")
    .map((line) => line.trim())
    .some((line) => line.length > 0 && !/^(?:->|→|⎿)+$/.test(line));
}
