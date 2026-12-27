/**
 * Master-detail editor over a chatBackend's user-defined presets. The list is the
 * source of truth `listPresets()` reads back; mutations persist via {@link presetManagerApi},
 * and the active selection (with a live `sessionId`) switches the session onto the preset's model.
 * Generalized — any chatBackend with presets, no hardcoded provider id.
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Plus, Trash2 } from "lucide-react";
import { agentDescriptorsRefreshing, subscribeAgentDescriptors } from "../../lib/agentDescriptorCache";
import type { ModelInfo } from "../../lib/types";
import { NumericInput } from "../shared/NumericInput";
import { GroupLabel } from "./shared";
import { getPresetManagerApi, type Preset, type PresetState } from "./presetManagerApi";
import { t } from "../../i18n";

function newId(): string {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (c?.randomUUID) return `preset-${c.randomUUID()}`;
  return `preset-${Math.floor(performance.now())}-${Math.floor(performance.now() * 1000) % 1000}`;
}

function readTemperature(preset: Preset | undefined): number | undefined {
  const t = preset?.params?.temperature;
  return typeof t === "number" ? t : undefined;
}

export function PresetManager({
  pluginId,
  models: retainedModels,
  sessionId,
}: {
  pluginId: string;
  models: ModelInfo[];
  sessionId?: string;
}) {
  const refreshing = useSyncExternalStore(subscribeAgentDescriptors, agentDescriptorsRefreshing, () => false);
  const models = refreshing ? [] : retainedModels;
  const [state, setState] = useState<PresetState>({ presets: [], activePreset: null });
  const stateRef = useRef(state);
  stateRef.current = state;
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selectedIdRef = useRef(selectedId);
  selectedIdRef.current = selectedId;

  useEffect(() => {
    let alive = true;
    getPresetManagerApi()
      .load(pluginId)
      .then((loaded) => {
        if (!alive) return;
        stateRef.current = loaded;
        setState(loaded);
        const nextSelected = loaded.activePreset ?? loaded.presets[0]?.id ?? null;
        selectedIdRef.current = nextSelected;
        setSelectedId(nextSelected);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [pluginId]);

  // Single commit path (optimistic update + persist), keeping listPresets() in lockstep with the editor.
  const commit = useCallback(
    (next: PresetState) => {
      stateRef.current = next;
      setState(next);
      void getPresetManagerApi()
        .save(pluginId, next)
        .catch(() => {});
    },
    [pluginId],
  );

  const selected = useMemo(
    () => state.presets.find((p) => p.id === selectedId) ?? null,
    [state.presets, selectedId],
  );

  const patchSelected = useCallback(
    (patch: Partial<Preset>) => {
      const currentSelectedId = selectedIdRef.current;
      if (!currentSelectedId) return;
      const currentState = stateRef.current;
      if (!currentState.presets.some((p) => p.id === currentSelectedId)) return;
      commit({
        ...currentState,
        presets: currentState.presets.map((p) => (p.id === currentSelectedId ? { ...p, ...patch } : p)),
      });
    },
    [commit],
  );

  const createPreset = useCallback(() => {
    const preset: Preset = { id: newId(), name: "New preset" };
    const currentState = stateRef.current;
    commit({ ...currentState, presets: [...currentState.presets, preset] });
    selectedIdRef.current = preset.id;
    setSelectedId(preset.id);
  }, [commit]);

  const deleteSelected = useCallback(() => {
    const currentSelectedId = selectedIdRef.current;
    if (!currentSelectedId) return;
    const currentState = stateRef.current;
    const presets = currentState.presets.filter((p) => p.id !== currentSelectedId);
    const activePreset = currentState.activePreset === currentSelectedId ? null : currentState.activePreset;
    commit({ presets, activePreset });
    const nextSelected = presets[0]?.id ?? null;
    selectedIdRef.current = nextSelected;
    setSelectedId(nextSelected);
  }, [commit]);

  const setActive = useCallback(() => {
    const currentSelectedId = selectedIdRef.current;
    if (!currentSelectedId) return;
    const currentState = stateRef.current;
    const currentSelected = currentState.presets.find((p) => p.id === currentSelectedId);
    if (!currentSelected) return;
    commit({ ...currentState, activePreset: currentSelected.id });
    if (sessionId && currentSelected.model) {
      void getPresetManagerApi()
        .applyToSession(pluginId, sessionId, currentSelected.model)
        .catch(() => {});
    }
  }, [commit, pluginId, sessionId]);

  const setTemperature = useCallback(
    (next: number | undefined) => {
      const currentSelectedId = selectedIdRef.current;
      if (!currentSelectedId) return;
      const currentSelected = stateRef.current.presets.find((p) => p.id === currentSelectedId);
      if (!currentSelected) return;
      const params = { ...(currentSelected.params ?? {}) };
      if (next === undefined) delete params.temperature;
      else params.temperature = next;
      patchSelected({ params });
    },
    [patchSelected],
  );

  return (
    <div style={{ marginBottom: 20 }} data-testid="extensions-presets">
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <GroupLabel>Presets</GroupLabel>
        <button
          type="button"
          data-testid="preset-new"
          onClick={createPreset}
          style={ghostBtn}
          title="Create a new preset"
        >
          <Plus size={12} />
          New preset
        </button>
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "minmax(140px, 200px) 1fr", gap: 12, marginTop: 6 }}>
        <div style={{ display: "flex", flexDirection: "column", gap: 3, minWidth: 0 }}>
          {state.presets.length === 0 ? (
            <div
              data-testid="preset-empty"
              style={{ fontSize: 12, color: "var(--ct-muted)", padding: "8px 2px", lineHeight: 1.5 }}
            >
              No presets yet. Create one to pair a system prompt with a model.
            </div>
          ) : (
            state.presets.map((p) => {
              const isActive = p.id === state.activePreset;
              const isSelected = p.id === selectedId;
              return (
                <button
                  key={p.id}
                  type="button"
                  data-testid="preset-row"
                  data-preset-id={p.id}
                  data-active={isActive ? "true" : undefined}
                  onClick={() => setSelectedId(p.id)}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 6,
                    textAlign: "left",
                    borderRadius: 6,
                    padding: "6px 8px",
                    fontSize: 12.5,
                    cursor: "pointer",
                    border: "1px solid",
                    borderColor: isSelected ? "var(--ct-accent, #6366f1)" : "var(--ct-border-subtle)",
                    background: isSelected
                      ? "color-mix(in srgb, var(--ct-accent, #6366f1) 12%, transparent)"
                      : "var(--ct-bg-elev)",
                    color: "var(--ct-fg)",
                  }}
                >
                  <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {p.name || t("Untitled")}
                  </span>
                  {isActive && (
                    <span
                      data-testid="preset-row-active"
                      data-preset-id={p.id}
                      style={{
                        flex: "none",
                        fontSize: 9.5,
                        fontWeight: 600,
                        letterSpacing: 0.3,
                        textTransform: "uppercase",
                        color: "var(--ct-accent, #818cf8)",
                      }}
                    >
                      active
                    </span>
                  )}
                </button>
              );
            })
          )}
        </div>

        <div style={{ minWidth: 0 }}>
          {selected ? (
            <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              <Field label={t("Name")}>
                <input
                  data-testid="preset-name"
                  value={selected.name}
                  placeholder="Preset name"
                  onInput={(e) => patchSelected({ name: e.currentTarget.value })}
                  style={inputStyle}
                />
              </Field>

              <Field label={t("System prompt")}>
                <textarea
                  data-testid="preset-system-prompt"
                  value={selected.systemPrompt ?? ""}
                  placeholder="Instructions sent to the model as its system prompt…"
                  rows={4}
                  onInput={(e) => patchSelected({ systemPrompt: e.currentTarget.value })}
                  style={{ ...inputStyle, resize: "vertical", fontFamily: "inherit", lineHeight: 1.5 }}
                />
              </Field>

              <div style={{ display: "grid", gridTemplateColumns: "1fr 120px", gap: 10 }}>
                <Field label={t("Model")}>
                  <select
                    data-testid="preset-model"
                    value={selected.model ?? ""}
                    onChange={(e) => patchSelected({ model: e.currentTarget.value || undefined })}
                    style={inputStyle}
                  >
                    <option value="">— Backend default —</option>
                    {models.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.display_name}
                      </option>
                    ))}
                  </select>
                </Field>
                <Field label={t("Temperature")}>
                  <NumericInput
                    key={selected.id}
                    data-testid="preset-temperature"
                    step={0.1}
                    min={0}
                    max={2}
                    value={readTemperature(selected)}
                    placeholder="—"
                    onValueChange={(n) => setTemperature(n)}
                    onEmpty={() => setTemperature(undefined)}
                    style={inputStyle}
                  />
                </Field>
              </div>

              <div style={{ display: "flex", gap: 8, marginTop: 2 }}>
                <button
                  type="button"
                  data-testid="preset-set-active"
                  onClick={setActive}
                  style={{ ...primaryBtn, cursor: "pointer" }}
                  title={sessionId ? t("Use this preset for the current session") : t("Make this the active preset")}
                >
                  {selected.id === state.activePreset
                    ? sessionId
                      ? t("Apply to session")
                      : t("Active")
                    : t("Set active")}
                </button>
                <button type="button" data-testid="preset-delete" onClick={deleteSelected} style={dangerBtn}>
                  <Trash2 size={12} />
                  Delete
                </button>
              </div>
            </div>
          ) : (
            <div style={{ fontSize: 12, color: "var(--ct-muted)", padding: "8px 2px" }}>
              Select a preset to edit, or create a new one.
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
      <span style={{ fontSize: 11, color: "var(--ct-muted)", fontWeight: 540 }}>{label}</span>
      {children}
    </label>
  );
}

const inputStyle: React.CSSProperties = {
  width: "100%",
  boxSizing: "border-box",
  fontSize: 12.5,
  borderRadius: 6,
  padding: "6px 8px",
  border: "1px solid var(--ct-border-subtle)",
  background: "var(--ct-bg)",
  color: "var(--ct-fg)",
};

const ghostBtn: React.CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  gap: 4,
  fontSize: 11.5,
  fontWeight: 540,
  borderRadius: 6,
  padding: "4px 9px",
  cursor: "pointer",
  border: "1px solid var(--ct-border-subtle)",
  background: "var(--ct-bg-elev)",
  color: "var(--ct-fg)",
};

const primaryBtn: React.CSSProperties = {
  fontSize: 12,
  fontWeight: 560,
  borderRadius: 6,
  padding: "5px 14px",
  border: "1px solid transparent",
  background: "var(--ct-accent, #6366f1)",
  color: "#fff",
};

const dangerBtn: React.CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  gap: 4,
  fontSize: 12,
  borderRadius: 6,
  padding: "5px 12px",
  cursor: "pointer",
  border: "1px solid rgba(229,115,115,0.4)",
  background: "transparent",
  color: "#e57373",
};
