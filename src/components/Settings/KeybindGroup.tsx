import { useState, type ReactNode } from "react";
import { AlertCircle, X } from "lucide-react";
import { appShortcutBinding, type AppShortcutAction, type AppShortcutBindings } from "../../lib/appShortcuts";
import type { AppConfig } from "../../lib/types";
import { Group, renderKbd } from "./shared";
import { t } from "../../i18n";

export interface KeybindNotice {
  tone: "warning" | "muted";
  message: string;
}

export function KeybindGroup({
  title,
  groupKey,
  bindings,
  config,
  onUpdate,
  removable,
  descriptions,
  notices,
  extras,
}: {
  title: string;
  groupKey?: string;
  bindings: [string, string][];
  config: AppConfig;
  onUpdate: (config: AppConfig) => void;
  removable?: ReadonlySet<string>;
  descriptions?: Partial<Record<string, string>>;
  notices?: Partial<Record<string, KeybindNotice | null>>;
  extras?: Partial<Record<string, ReactNode>>;
}) {
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const rawBindings = config.keybindings as unknown as AppShortcutBindings;

  return (
    <Group title={title} groupKey={groupKey}>
      <div className="space-y-1">
        {bindings.map(([key, label]) => {
          const isRemovable = removable?.has(key) ?? false;
          const rawValue = (config.keybindings as unknown as Record<string, string | undefined>)[key];
          const value = rawValue !== undefined ? rawValue : appShortcutBinding(key as AppShortcutAction, rawBindings);
          const isEditing = editingKey === key;
          const notice = notices?.[key] ?? null;
          const description = descriptions?.[key];
          return (
            <div key={key} className="space-y-0.5">
              <div
                className="flex items-center justify-between py-0.5 gap-2"
                data-testid="settings-keybinding-row"
                data-keybinding-key={key}
              >
                <div className="min-w-0">
                  <span className="block text-xs text-[var(--ct-muted-fg)]">{label}</span>
                  {description && <span className="block text-[11px] text-[var(--ct-muted-fg)] opacity-75">{description}</span>}
                </div>
                <div className="flex items-center gap-1">
                  {isEditing ? (
                    <input
                      type="text"
                      data-testid="settings-keybinding-input"
                      data-keybinding-key={key}
                      autoFocus
                      placeholder={isRemovable ? t("Empty to disable") : undefined}
                      value={value}
                      onChange={(e) => {
                        const next = { ...config, keybindings: { ...config.keybindings, [key]: e.target.value } };
                        onUpdate(next);
                      }}
                      onBlur={() => setEditingKey(null)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === "Escape") {
                          e.stopPropagation();
                          setEditingKey(null);
                        }
                      }}
                      className="w-36 bg-[var(--ct-bg)] border border-[var(--ct-accent)] rounded px-2 py-0.5 text-[11px] text-[var(--ct-fg)] focus:outline-none text-right font-mono"
                    />
                  ) : (
                    <button
                      type="button"
                      data-testid="settings-keybinding-display"
                      data-keybinding-key={key}
                      onClick={() => setEditingKey(key)}
                      className="flex items-center gap-1 px-1.5 py-0.5 rounded hover:bg-[var(--ct-hover)] transition-colors"
                      title="Click to edit"
                    >
                      {renderKbd(value)}
                    </button>
                  )}
                  {isRemovable && value.trim().length > 0 && (
                    <button
                      type="button"
                      data-testid="settings-keybinding-clear"
                      data-keybinding-key={key}
                      aria-label={t("Remove {label} shortcut", { label })}
                      title="Remove shortcut"
                      onClick={() => {
                        setEditingKey(null);
                        onUpdate({ ...config, keybindings: { ...config.keybindings, [key]: "" } });
                      }}
                      className="inline-flex h-5 w-5 items-center justify-center rounded text-[var(--ct-muted-fg)] hover:bg-[var(--ct-hover)] hover:text-[var(--ct-fg)] transition-colors"
                    >
                      <X size={12} aria-hidden="true" />
                    </button>
                  )}
                </div>
              </div>
              {notice && (
                <p
                  role="status"
                  data-testid="settings-keybinding-notice"
                  data-keybinding-key={key}
                  className={notice.tone === "warning"
                    ? "mt-1.5 mb-0 flex items-center gap-1.5 text-xs text-[var(--ct-warn, #d29922)]"
                    : "mt-1.5 mb-0 flex items-center gap-1.5 text-xs text-[var(--ct-muted-fg)]"}
                >
                  {notice.tone === "warning" && <AlertCircle size={13} className="shrink-0" aria-hidden="true" />}
                  <span>{notice.message}</span>
                </p>
              )}
              {extras?.[key]}
            </div>
          );
        })}
      </div>
    </Group>
  );
}
