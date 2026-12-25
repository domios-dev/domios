import type { ReactNode } from "react";
import { Check } from "lucide-react";
import type { ProviderDescriptor } from "../../lib/types";
import { AgentIcon } from "../AgentIcon";
import { Segmented } from "../shared/Segmented";
import { reasoningEffortsForModel } from "../../lib/newSessionChoice";
import "./harnessPicker.css";
import { t } from "../../i18n";

/**
 * Harness, model and effort in one panel: harnesses are rows, the chosen one opens its models right under it and
 * its effort below them. Nothing opens a second menu, so a switch is chosen in place.
 */
export function HarnessPicker({ providers, providerId, modelId, effortId, currentProviderId, currentModelId, disabledProviderIds,
  disabled = false, modelSlot, describedBy, onProviderChange, onModelChange, onEffortChange, onInstallProvider }: {
  providers: readonly ProviderDescriptor[];
  providerId: string;
  modelId: string;
  effortId?: string;
  currentProviderId?: string | null;
  currentModelId?: string | null;
  disabledProviderIds?: ReadonlySet<string>;
  disabled?: boolean;
  /** A free model field for a harness that publishes no model list. */
  modelSlot?: ReactNode;
  describedBy?: string;
  onProviderChange(id: string): void;
  onModelChange(id: string): void;
  onEffortChange?(id: string): void;
  onInstallProvider?(id: string): void;
}) {
  return <div role="radiogroup" aria-label="Harness" aria-describedby={describedBy} className="harness-picker">
    {providers.map((provider) => {
      const selected = provider.id === providerId;
      const unavailable = disabledProviderIds?.has(provider.id) === true;
      const current = provider.id === currentProviderId;
      return <div key={provider.id} className="harness-picker__harness" data-selected={selected ? "true" : undefined}>
        <button type="button" role="radio" aria-checked={selected} disabled={disabled || unavailable}
          className="harness-picker__row" onClick={() => { if (!selected) onProviderChange(provider.id); }}>
          <AgentIcon providerId={provider.id} className="harness-picker__glyph" />
          <span className="harness-picker__name">{provider.display_name}</span>
          {current && <span className="harness-picker__current">Current</span>}
          {unavailable && <span className="harness-picker__current">Not installed</span>}
          {selected && !unavailable && <Check aria-hidden size={14} className="harness-picker__check" />}
        </button>
        {unavailable && onInstallProvider && <button type="button" className="harness-picker__install" disabled={disabled}
          onClick={() => onInstallProvider(provider.id)}>Install</button>}
        {selected && !unavailable && <HarnessDetail provider={provider} modelId={modelId} effortId={effortId}
          currentModelId={current ? currentModelId : null} disabled={disabled} modelSlot={modelSlot}
          onModelChange={onModelChange} onEffortChange={onEffortChange} />}
      </div>;
    })}
  </div>;
}

function HarnessDetail({ provider, modelId, effortId, currentModelId, disabled, modelSlot, onModelChange, onEffortChange }: {
  provider: ProviderDescriptor;
  modelId: string;
  effortId?: string;
  currentModelId?: string | null;
  disabled: boolean;
  modelSlot?: ReactNode;
  onModelChange(id: string): void;
  onEffortChange?(id: string): void;
}) {
  const models = provider.available_models;
  const efforts = reasoningEffortsForModel(provider, modelId);
  return <div className="harness-picker__detail">
    {models.length === 0 ? modelSlot : <div role="radiogroup" aria-label={t("{provider} model", { provider: provider.display_name })} className="harness-picker__models">
      {models.map((model) => {
        const unavailable = model.available === false || model.availability === "unavailable";
        const selected = model.id === modelId;
        return <button key={model.id} type="button" role="radio" aria-checked={selected} disabled={disabled || unavailable}
          className="harness-picker__model" onClick={() => onModelChange(model.id)}>
          <span className="harness-picker__model-name">{model.display_name}</span>
          {model.id === currentModelId && <span className="harness-picker__current">Current</span>}
          {selected && <Check aria-hidden size={13} className="harness-picker__check" />}
        </button>;
      })}
    </div>}
    {efforts.length > 0 && onEffortChange && <div className="harness-picker__effort">
      <span className="harness-picker__label">Effort</span>
      <Segmented aria-label={t("Effort")} value={effortId ?? null} onChange={onEffortChange}
        options={efforts.map((effort) => ({ value: effort.id, label: `${effort.display_name.charAt(0).toUpperCase()}${effort.display_name.slice(1)}`, disabled }))} />
    </div>}
  </div>;
}
