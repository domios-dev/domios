import { useEffect, useRef, type KeyboardEvent } from "react";
import { Check, ChevronDown, Pencil, Plus, Trash2, UserRound } from "lucide-react";
import { DropdownMenu, SELECT_TRIGGER, type DropdownMenuEntry } from "../shared/DropdownMenu";
import { CLEAN_PROFILE, NEW_PROFILE_OPTION, type ResolvedToolbarItem } from "./surfaceChromeModel";
import { surfaceIcon } from "./surfaceIcons";
import { t } from "../../i18n";

export interface SurfaceToolbarProps {
  label: string;
  items: ResolvedToolbarItem[];
  visible?: boolean;
  onButton(id: string): void;
  onToggle(id: string): void;
  onSubmit(id: string, value: string): void;
  onSelect(id: string, value: string): void;
  onProfileAction?(kind: "rename" | "delete", name: string): void;
}

const ICON_SIZE = 16;

function IconOrLabel({ icon, label }: { icon?: string; label: string }) {
  const Icon = surfaceIcon(icon);
  return Icon ? <Icon size={ICON_SIZE} aria-hidden="true" /> : <span>{label}</span>;
}

// Uncontrolled so a page navigating underneath never overwrites what the user is typing.
function ToolbarInput({ item, onSubmit }: { item: Extract<ResolvedToolbarItem, { kind: "input" }>; onSubmit: (value: string) => void }) {
  const ref = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    const input = ref.current;
    if (input && input.ownerDocument.activeElement !== input) input.value = item.value;
  }, [item.value]);
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    const input = event.currentTarget;
    if (event.key === "Enter") {
      event.preventDefault();
      onSubmit(input.value);
      input.blur();
    } else if (event.key === "Escape" && !event.shiftKey) {
      event.preventDefault();
      event.stopPropagation();
      input.value = item.value;
      input.blur();
    }
  };
  return (
    <input
      ref={ref}
      type="text"
      className="ct-surface-pill ct-surface-address"
      aria-label={item.label}
      placeholder={item.placeholder}
      spellCheck={false}
      autoComplete="off"
      disabled={item.disabled}
      defaultValue={item.value}
      onBlur={(event) => { event.currentTarget.value = item.value; }}
      onKeyDown={onKeyDown}
    />
  );
}

function ProfilePicker({ item, onSelect, onProfileAction }: {
  item: Extract<ResolvedToolbarItem, { kind: "select" }>;
  onSelect(value: string): void;
  onProfileAction?: SurfaceToolbarProps["onProfileAction"];
}) {
  const label = item.options.find((option) => option.value === item.value)?.label ?? item.label;
  const entries: DropdownMenuEntry[] = item.options.filter(({ value }) => value !== NEW_PROFILE_OPTION).map(({ label, value }) => {
    const active = value === item.value;
    return {
      label,
      selected: active,
      icon: active ? <Check size={14} aria-hidden="true" /> : <UserRound size={14} aria-hidden="true" />,
      onClick: () => onSelect(value),
      ...(value !== CLEAN_PROFILE && onProfileAction ? {
        submenuTrigger: "kebab" as const,
        submenu: {
          label,
          description: active ? t("Switch profiles to edit or delete this one.") : undefined,
          showDescription: active,
          items: [
            { label: t("Rename"), icon: <Pencil size={14} aria-hidden="true" />, disabled: active, onClick: () => onProfileAction("rename", value) },
            { label: t("Delete"), icon: <Trash2 size={14} aria-hidden="true" />, disabled: active, danger: true, onClick: () => onProfileAction("delete", value) },
          ],
        },
      } : {}),
    };
  });
  if (item.options.some(({ value }) => value === NEW_PROFILE_OPTION)) {
    entries.push({ separator: true, key: "profile-actions" }, {
      label: t("Add profile"),
      icon: <Plus size={14} aria-hidden="true" />,
      onClick: () => onSelect(NEW_PROFILE_OPTION),
    });
  }
  return <DropdownMenu
    placement="bottom-end"
    maxWidth={260}
    maxHeight={360}
    items={entries}
    disabled={item.disabled}
    menuLabel="Browser profiles"
    trigger={<button type="button" className={`${SELECT_TRIGGER} ct-surface-profile`}
      aria-label={`${item.label}: ${label}`} disabled={item.disabled}>
      <UserRound size={14} aria-hidden="true" />
      <span className="min-w-0 flex-1 truncate text-left">{label}</span>
      <ChevronDown size={12} aria-hidden="true" />
    </button>}
  />;
}

export function SurfaceToolbar({ label, items, visible = true, onButton, onToggle, onSubmit, onSelect, onProfileAction }: SurfaceToolbarProps) {
  return (
    <div
      role="toolbar"
      aria-label={t("{label} controls", { label })}
      data-toast-obstacle={visible ? "" : undefined}
      className="ct-surface-toolbar ct-jobs-header"
    >
      {items.map((item) => {
        switch (item.kind) {
          case "input":
            return <ToolbarInput key={item.id} item={item} onSubmit={(value) => onSubmit(item.id, value)} />;
          case "select":
            return <div key={item.id} className="ct-surface-profile-slot">
              <ProfilePicker item={item} onSelect={(value) => onSelect(item.id, value)} onProfileAction={onProfileAction} />
            </div>;
          case "toggle":
            return (
              <button
                key={item.id}
                type="button"
                className={`${item.icon ? "ct-surface-icon-btn" : "ct-surface-pill ct-surface-take"} ct-liquid-interactive`}
                aria-label={item.label}
                aria-pressed={item.pressed}
                title={item.label}
                disabled={item.disabled}
                onClick={() => onToggle(item.id)}
              >
                <IconOrLabel icon={item.icon} label={item.label} />
              </button>
            );
          case "button":
            return (
              <button
                key={item.id}
                type="button"
                className="ct-surface-icon-btn ct-liquid-interactive"
                aria-label={item.label}
                title={item.label}
                disabled={item.disabled}
                onClick={() => onButton(item.id)}
              >
                <IconOrLabel icon={item.icon} label={item.label} />
              </button>
            );
        }
      })}
    </div>
  );
}
