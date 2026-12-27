import { useMemo } from "react";
import { availableTerminalFonts, DEFAULT_TERMINAL_FONT } from "../../lib/terminalFonts";
import { DropdownSelect, type DropdownSelectOption } from "../shared/DropdownMenu";
import { t } from "../../i18n";

export function TerminalFontPicker({ family, onChange }: { family: string; onChange: (value: string) => void }) {
  const available = useMemo(availableTerminalFonts, []);
  const options: DropdownSelectOption[] = [
    { value: DEFAULT_TERMINAL_FONT, label: t("Default") },
    { value: "monospace", label: t("System monospace") },
    ...available.map(name => ({
      value: name === family ? family : `${name}, monospace`,
      label: name,
      content: <span style={{ fontFamily: `"${name}", monospace` }}>{name}</span>,
    })),
  ];
  if (family && !options.some(option => option.value === family)) options.unshift({ value: family, label: family });

  return <div className="ct-settings-toggle">
    <span>Font</span>
    <div className="w-56 max-w-full min-w-0">
      <DropdownSelect aria-label="Font" value={family || DEFAULT_TERMINAL_FONT} options={options} onChange={onChange}
        data-testid="settings-font-family-select" menuMaxHeight={280} />
    </div>
  </div>;
}
