/** chatBackend model picker backed by the live provider catalog and session API. */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Check, ChevronUp } from "lucide-react";
import type { ModelInfo } from "../../lib/types";
import { useAgentProviders } from "../../hooks/useAgentProviders";
import { getChatModelBubbleApi } from "./chatModelBubbleApi";
import { setCachedShellModel } from "../../lib/shellSessionModel";
import { AnchoredPopover } from "../shared/AnchoredPopover";
import { t } from "../../i18n";

export function ChatModelBubble({
  pluginId,
  sessionId,
  readOnly = false,
}: {
  pluginId: string;
  sessionId: string;
  readOnly?: boolean;
}) {
  const { providers, loading: catalogLoading } = useAgentProviders();
  const models = useMemo(
    () => providers.find((provider) => provider.id === pluginId)?.available_models ?? [],
    [pluginId, providers],
  );
  const [currentModel, setCurrentModel] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    let alive = true;
    const api = getChatModelBubbleApi();
    api.sessionInfo(pluginId, sessionId)
      .then((info) => {
        if (!alive) return;
        const resolved = info?.model ?? null;
        setCurrentModel(resolved);
        setCachedShellModel(pluginId, sessionId, resolved);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [pluginId, sessionId]);

  const label = useMemo(() => {
    if (!currentModel) return null;
    return models.find((m) => m.id === currentModel)?.display_name ?? currentModel;
  }, [currentModel, models]);

  const doSwitch = useCallback(
    async (model: ModelInfo) => {
      setBusy(true);
      try {
        const info = await getChatModelBubbleApi().switchModel(pluginId, sessionId, model.id);
        const resolved = info?.model ?? model.id;
        setCurrentModel(resolved);
        setCachedShellModel(pluginId, sessionId, resolved);
      } catch {
        // Leave the displayed model unchanged on failure — honest over guessing.
      } finally {
        setBusy(false);
      }
    },
    [pluginId, sessionId],
  );

  const choose = useCallback(
    async (model: ModelInfo) => {
      setOpen(false);
      if (model.id === currentModel) return;
      await doSwitch(model);
    },
    [currentModel, doSwitch],
  );

  if (catalogLoading || models.length === 0) {
    const status = catalogLoading ? "Loading model catalog…" : "No models published";
    return (
      <span
        data-testid="chat-model-bubble-status"
        role="status"
        aria-live="polite"
        className="ct-chat-model-bubble inline-flex h-7 items-center rounded-full border px-2 text-xs"
        style={{
          borderColor: "var(--ct-border)",
          color: "var(--ct-muted-fg)",
          opacity: 0.75,
        }}
      >
        {status}
      </span>
    );
  }

  if (readOnly) {
    return (
      <span
        data-testid="chat-model-bubble"
        data-readonly="true"
        className="ct-chat-model-bubble inline-flex h-7 items-center rounded-full border px-2 text-xs font-mono"
        style={{
          background: "color-mix(in srgb, var(--ct-accent, #58a6ff) 8%, transparent)",
          borderColor: "color-mix(in srgb, var(--ct-accent, #58a6ff) 22%, transparent)",
          color: "var(--ct-muted-fg)",
          opacity: 0.85,
        }}
        title="Model (read-only)"
      >
        <span>{label ?? t("Model")}</span>
      </span>
    );
  }

  return (
    <div
      className="relative inline-flex"
      style={{
        zIndex: 20,
      }}
    >
      <button
        ref={triggerRef}
        type="button"
        data-testid="chat-model-bubble"
        className="ct-chat-model-bubble inline-flex h-7 items-center gap-1 rounded-full border px-2 text-xs font-mono hover:brightness-110"
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => setOpen((v) => !v)}
        disabled={busy}
        title="Switch model"
        aria-haspopup="menu"
        aria-expanded={open}
        style={{
          background: "color-mix(in srgb, var(--ct-accent, #58a6ff) 12%, transparent)",
          borderColor: "color-mix(in srgb, var(--ct-accent, #58a6ff) 30%, transparent)",
          color: "var(--ct-muted-fg)",
          opacity: busy ? 0.6 : 1,
        }}
      >
        <span>{label ?? t("Select model")}</span>
        <ChevronUp size={11} className="opacity-70" />
      </button>
      <AnchoredPopover open={open} anchor={triggerRef} placement="top-start" onClose={() => setOpen(false)}>
        <div
          role="menu"
          aria-label="Available models"
          className="ct-menu"
          style={{ maxHeight: 260, overflowY: "auto" }}
        >
          {models.map((model) => {
            const selected = model.id === currentModel;
            return (
              <button
                key={model.id}
                type="button"
                data-testid="chat-model-option"
                data-model-id={model.id}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => void choose(model)}
                role="menuitemradio"
                aria-checked={selected}
                aria-label={model.display_name}
                className="ct-menu-row"
              >
                <span className="ct-menu-row__icon">{selected && <Check size={14} />}</span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate">{model.display_name}</span>
                  <span className="ct-menu-row__description font-mono">{model.id}</span>
                </span>
              </button>
            );
          })}
        </div>
      </AnchoredPopover>

    </div>
  );
}
