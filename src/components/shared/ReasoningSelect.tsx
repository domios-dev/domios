import { Check, ChevronDown } from "lucide-react";
import { DropdownMenu, type DropdownSelectOption } from "./DropdownMenu";
import { t } from "../../i18n";
import "./reasoningSelect.css";

export function ReasoningSelect({ value, options, disabled, onChange }: {
  value?: string;
  options: readonly DropdownSelectOption[];
  disabled?: boolean;
  onChange: (value: string) => void;
}) {
  const label = options.find(option => option.value === value)?.label ?? value ?? t("Default");
  return <DropdownMenu className="ct-reasoning-select" menuLabel={t("Reasoning")} maxHeight={280} disabled={disabled} focusOnPointerOpen
    trigger={<button type="button" className="ct-menu-row ct-reasoning-select__trigger" disabled={disabled} aria-label={t("Reasoning: {level}", { level: label })}>
      <span className="ct-reasoning-select__label">{t("Reasoning")}</span>
      <span className="ct-reasoning-select__value">{label}</span>
      <ChevronDown size={12} aria-hidden />
    </button>}
    items={options.map(option => ({
      label: option.label,
      description: option.description,
      disabled: disabled || option.disabled,
      selected: option.value === value,
      icon: option.value === value ? <Check size={14} aria-hidden /> : <span className="w-3.5 h-3.5" />,
      onClick: () => onChange(option.value),
    }))} />;
}
