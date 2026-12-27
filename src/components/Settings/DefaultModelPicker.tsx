import type { RuntimeServiceTierSelection as ServiceTierSelection } from "../../../packages/plugin-sdk/src/agentRuntime";
import { useRef, useState } from "react";
import { ChevronDown } from "lucide-react";
import type { ProviderDescriptor } from "../../lib/types";
import { useAgentDescriptor } from "../../lib/useAgentDescriptor";
import { ModelPickerPopover } from "../Terminal/StatusLineModelPicker";
import { withHarnessDefault } from "../../lib/newSessionChoice";
import { currentModelId } from "../Terminal/statusLinePickerModel";
import { t } from "../../i18n";

export function DefaultModelPicker({ providerId, descriptor: providedDescriptor, value, serviceTier, onChange }: {
  providerId: string;
  descriptor?: ProviderDescriptor;
  value: string;
  serviceTier?: ServiceTierSelection;
  onChange: (model: string, serviceTier?: ServiceTierSelection) => void;
}) {
  const localDescriptor = useAgentDescriptor(providerId);
  const listed = providedDescriptor ?? localDescriptor;
  const descriptor = listed && withHarnessDefault(listed);
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const current = currentModelId(descriptor, [value, listed?.model_catalogue?.harnessDefault ? undefined : listed?.default_model]);
  const label = descriptor?.available_models.find((model) => model.id === current)?.display_name ?? value;
  const close = () => {
    setOpen(false);
    trigger.current?.focus({ preventScroll: true });
  };
  return <div className="min-w-0">
    <button ref={trigger} type="button" className="ct-bar-pill max-w-full" aria-label="Choose default model"
      aria-haspopup="dialog" aria-expanded={open} disabled={!descriptor} onClick={() => setOpen((previous) => !previous)}>
      <span className="min-w-0 truncate">{label || (descriptor ? t("Harness default") : t("Loading models…"))}</span>
      <ChevronDown size={13} aria-hidden="true" />
    </button>
    {open && descriptor && <ModelPickerPopover key={descriptor.id} descriptor={descriptor}
      gate={{ interactive: true, timing: "live", confirmRestart: false, note: t("Used for new sessions") }}
      triggerRef={trigger} currentModel={current} currentEffort={undefined} currentServiceTier={serviceTier} showReasoning={false} busy={false} failure={null}
      onCommit={(selection) => { onChange(selection.model, selection.serviceTier); close(); }} onClose={close} />}
  </div>;
}
