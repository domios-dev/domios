import { nativeBridge } from "../../lib/nativeBridge";
/**
 * Generic settings panel renderer driven by `SettingField[]` from a plugin.
 *
 * One sub-component per `SettingField` variant. New variants are added by
 * extending the `SettingField` union in `lib/types.ts` AND adding a case here.
 * No per-plugin React components, no `if (providerId === "claude")` branches.
 *
 * Reads/writes plugin settings under `agents.<providerId>.<key>` in the
 * top-level `AppConfig`. Caller passes the providerId; this component doesn't
 * know which plugin it's rendering for.
 */
import { useCallback, useEffect, useId, useState } from "react";
import { ArrowRight, Plus, X } from "lucide-react";
import { DefaultModelPicker } from "./DefaultModelPicker";
import { invoke } from "../../lib/bridge";
import { Button } from "../shared/Button";
import { Chip, type ChipVariant } from "../shared/Chip";
import { FormRow } from "../shared/FormRow";
import { LiquidToggle } from "../shared/LiquidToggle";
import { NumericInput } from "../shared/NumericInput";
import { mapQueryResultToVariantId, SchemaActionBar, segmentActionRuns } from "./SchemaActions";
import { t } from "../../i18n";

import type {
  AppConfig,
  BadgeStyle,
  BadgeVariant,
  ProviderConfig,
  ProviderDescriptor,
  SettingField,
} from "../../lib/types";

type ArraySettingField = Extract<SettingField, { kind: "array" }>;
type ObjectArrayItemField = ArraySettingField["item"]["fields"][number];

interface SchemaRendererProps {
  schema: SettingField[];
  providerId: string;
  providerDescriptor?: ProviderDescriptor;
  config: AppConfig;
  onChange: (providerId: string, patch: Partial<ProviderConfig>) => void;
  /**
   * When set, field values are read from this record instead of
   * `config.agents[providerId]`. Used by non-agent surfaces (plugin settings
   * read/write `config.plugins.<id>`). When provided, the agent-only
   * `[agent]` resume-toggle fallback is skipped.
   */
  values?: Record<string, unknown>;
  hideActions?: boolean;
  disableActions?: boolean;
  remoteMachineName?: string;
  hidePathLinks?: boolean;
}

export function SchemaRenderer({
  schema,
  providerId,
  providerDescriptor,
  config,
  onChange,
  values,
  hideActions,
  disableActions,
  remoteMachineName,
  hidePathLinks,
}: SchemaRendererProps) {
  const providerConfig = (values ?? config.agents?.[providerId] ?? {}) as ProviderConfig;
  return (
    <div className="space-y-4" data-testid="settings-schema" data-provider-id={providerId}>
      <FieldList
        fields={schema}
        providerId={providerId}
        providerDescriptor={providerDescriptor}
        providerConfig={providerConfig}
        config={config}
        onChange={onChange}
        agentNamespace={values === undefined}
        hideActions={hideActions}
        disableActions={disableActions}
        remoteMachineName={remoteMachineName}
        hidePathLinks={hidePathLinks}
      />
    </div>
  );
}

// fallback). Only meaningful for agent providers; plugin surfaces pass values.
function globalToggleFallback(key: string, config: AppConfig, agentNamespace: boolean): boolean | undefined {
  if (!agentNamespace) return undefined;
  if (key === "resume_sessions") return config.agent?.resume_sessions;
  return undefined;
}

interface FieldRendererProps {
  field: SettingField;
  providerId: string;
  providerDescriptor?: ProviderDescriptor;
  providerConfig: ProviderConfig;
  config: AppConfig;
  onChange: (providerId: string, patch: Partial<ProviderConfig>) => void;
  agentNamespace: boolean;
  hideActions?: boolean;
  disableActions?: boolean;
  remoteMachineName?: string;
  hidePathLinks?: boolean;
}

interface FieldListProps extends Omit<FieldRendererProps, "field"> {
  fields: SettingField[];
}

function FieldList({ fields, ...rest }: FieldListProps) {
  return (
    <>
      {segmentActionRuns(fields).map((segment, i) =>
        segment.kind === "actions"
          ? (rest.hideActions ? null : <SchemaActionBar key={i} actions={segment.actions} disabled={rest.disableActions} remoteMachineName={rest.remoteMachineName} />)
          : <FieldRenderer key={i} field={segment.field} {...rest} />,
      )}
    </>
  );
}

function FieldRenderer({
  field,
  providerId,
  providerDescriptor,
  providerConfig,
  config,
  onChange,
  agentNamespace,
  hideActions,
  disableActions,
  remoteMachineName,
  hidePathLinks,
}: FieldRendererProps) {
  const fieldId = useId();
  switch (field.kind) {
    case "section": {
      const badges = field.fields.filter((sub) => sub.kind === "badge");
      const body = field.fields.filter((sub) => sub.kind !== "badge");
      return (
        <section
          className="ct-card ct-card--static p-4 space-y-3.5"
          data-testid="settings-schema-section"
        >
          <div className="space-y-1">
            <div className="flex items-center justify-between gap-3">
              <h4 className="m-0 text-[13.5px] font-semibold leading-snug text-[var(--ct-fg)]">
                {field.title}
              </h4>
              {badges.length > 0 && (
                <div className="flex flex-none items-center gap-1.5">
                  <FieldList fields={badges}
                    providerId={providerId}
                    providerDescriptor={providerDescriptor}
                    providerConfig={providerConfig}
                    config={config}
                    onChange={onChange}
                    agentNamespace={agentNamespace}
                    hideActions={hideActions}
                    disableActions={disableActions}
                    remoteMachineName={remoteMachineName}
                    hidePathLinks={hidePathLinks}
                  />
                </div>
              )}
            </div>
            {field.description && (
              <p className="m-0 text-xs leading-relaxed text-[var(--ct-muted-fg)]">{field.description}</p>
            )}
          </div>
          <FieldList
            fields={body}
            providerId={providerId}
            providerDescriptor={providerDescriptor}
            providerConfig={providerConfig}
            config={config}
            onChange={onChange}
            agentNamespace={agentNamespace}
            hideActions={hideActions}
            disableActions={disableActions}
            remoteMachineName={remoteMachineName}
            hidePathLinks={hidePathLinks}
          />
        </section>
      );
    }

    case "toggle": {
      const value = (providerConfig[field.key] as boolean | undefined)
        ?? globalToggleFallback(field.key, config, agentNamespace)
        ?? field.default;
      return (
        <ToggleField
          label={field.label}
          description={field.description}
          checked={value}
          onChange={(v) => onChange(providerId, { [field.key]: v })}
        />
      );
    }

    case "text": {
      const value = (providerConfig[field.key] as string | undefined) ?? field.default ?? "";
      return (
        <div data-testid="settings-schema-field" data-settings-field={field.key}>
          <FormRow label={field.label} htmlFor={fieldId} hint={field.description}>
            <input
              id={fieldId}
              type="text"
              data-testid="settings-schema-text"
              data-settings-field={field.key}
              value={value}
              placeholder={field.placeholder}
              onChange={(e) => onChange(providerId, { [field.key]: e.target.value })}
              className="ct-input ct-input--compact w-full"
            />
          </FormRow>
        </div>
      );
    }

    case "number": {
      const value = (providerConfig[field.key] as number | undefined) ?? field.default ?? 0;
      return (
        <div data-testid="settings-schema-field" data-settings-field={field.key}>
          <FormRow label={field.label} htmlFor={fieldId} hint={field.description}>
            <NumericInput
              id={fieldId}
              data-testid="settings-schema-number"
              data-settings-field={field.key}
              value={value}
              min={field.min}
              max={field.max}
              onValueChange={(n) => onChange(providerId, { [field.key]: n })}
              className="ct-input ct-input--compact w-full"
            />
          </FormRow>
        </div>
      );
    }

    case "select": {
      const value = (providerConfig[field.key] as string | undefined) ?? field.default ?? "";
      if (agentNamespace && field.key === "default_model") {
        return <div data-testid="settings-schema-field" data-settings-field={field.key}>
          <FormRow label={field.label} hint={field.description}>
            <DefaultModelPicker providerId={providerId} descriptor={providerDescriptor} value={value} serviceTier={typeof providerConfig.default_service_tier === "string" ? {id:providerConfig.default_service_tier || null} : undefined}
              onChange={(model, serviceTier) => onChange(providerId, { [field.key]: model, ...(serviceTier !== undefined ? { default_service_tier: serviceTier.id ?? "" } : {}) })} />
          </FormRow>
        </div>;
      }
      return (
        <div data-testid="settings-schema-field" data-settings-field={field.key}>
          <FormRow label={field.label} htmlFor={fieldId} hint={field.description}>
            <select
              id={fieldId}
              data-testid="settings-schema-select"
              data-settings-field={field.key}
              value={value}
              onChange={(e) => onChange(providerId, { [field.key]: e.target.value })}
              className="ct-input ct-input--compact w-full"
            >
              {field.options.map(([id, label]) => (
                <option key={id} value={id}>{label}</option>
              ))}
            </select>
          </FormRow>
        </div>
      );
    }

    case "array": {
      const stored = providerConfig[field.key];
      const value = Array.isArray(stored)
        ? (stored as Record<string, unknown>[])
        : field.default ?? [];
      return (
        <ObjectArrayField
          field={field}
          value={value}
          onChange={(next) => onChange(providerId, { [field.key]: next })}
        />
      );
    }

    case "api_key":
      return (
        <div className="space-y-1.5" data-testid="settings-schema-api-key" data-settings-field={field.env_var}>
          <div className="text-xs text-[var(--ct-fg)]">{field.label}</div>
          <div className="flex items-center gap-2 text-[10px] text-[var(--ct-muted-fg)]">
            <span>set via</span>
            <code className="px-1.5 py-0.5 rounded bg-[var(--ct-bg)] border border-[var(--ct-border)] font-mono">
              {field.env_var}
            </code>
            {field.link && (
              <a
                href={field.link}
                target="_blank"
                rel="noreferrer"
                className="text-[var(--ct-accent)] hover:underline"
              >
                docs
              </a>
            )}
          </div>
        </div>
      );

    case "info":
      return <InfoField title={field.title} body={field.body} level={field.level} />;

    case "path_link":
      if (hidePathLinks) return null;
      return <PathLinkField label={field.label} path={field.path} />;

    case "badge":
      if (disableActions) return null;
      return (
        <BadgeField
          queryCommand={field.query_command}
          queryArgs={field.query_args}
          variants={field.variants}
        />
      );

    case "action":
      if (hideActions) return null;
      return <SchemaActionBar actions={[field]} disabled={disableActions} remoteMachineName={remoteMachineName} />;

    case "when": {
      const dependent = providerConfig[field.field];
      const visible = JSON.stringify(dependent) === JSON.stringify(field.equals);
      if (!visible) return null;
      return (
        <>
          <FieldList
            fields={field.then}
            providerId={providerId}
            providerDescriptor={providerDescriptor}
            providerConfig={providerConfig}
            config={config}
            onChange={onChange}
            agentNamespace={agentNamespace}
            hideActions={hideActions}
            disableActions={disableActions}
            remoteMachineName={remoteMachineName}
            hidePathLinks={hidePathLinks}
          />
        </>
      );
    }

    default:
      // Exhaustiveness — unreachable.
      return null;
  }
}

// ── Sub-components ───────────────────────────────────────────────

type CompactPairField = Extract<ObjectArrayItemField, { kind: "text" | "number" }>;

function isCompactPairArray(
  fields: readonly ObjectArrayItemField[],
): fields is readonly [CompactPairField, CompactPairField] {
  return (
    fields.length === 2
    && fields.every((sub) => sub.kind === "text" || sub.kind === "number")
  );
}

function ObjectArrayField({
  field,
  value,
  onChange,
}: {
  field: ArraySettingField;
  value: Record<string, unknown>[];
  onChange: (next: Record<string, unknown>[]) => void;
}) {
  const itemLabel = field.item_label ?? t("Entry");
  const addNoun = itemLabel.toLowerCase();
  const compactPairFields = isCompactPairArray(field.item.fields) ? field.item.fields : null;
  const add = () => onChange([...value, createDefaultObject(field.item.fields)]);
  const remove = (index: number) => onChange(value.filter((_, i) => i !== index));
  const update = (index: number, key: string, nextValue: unknown) => {
    onChange(value.map((item, i) => (i === index ? { ...item, [key]: nextValue } : item)));
  };

  return (
    <div className="space-y-2.5" data-testid="settings-schema-array" data-settings-field={field.key}>
      <div className="space-y-0.5">
        <div className="text-xs font-medium text-[var(--ct-fg)]">{field.label}</div>
        {field.description && (
          <p className="m-0 text-[11px] leading-relaxed text-[var(--ct-muted-fg)]">{field.description}</p>
        )}
      </div>

      {value.length === 0 ? (
        <div
          data-testid="settings-schema-array-empty"
          className="rounded-[10px] border border-dashed border-[var(--ct-border)] bg-[color-mix(in_srgb,var(--ct-fg)_1.5%,var(--ct-bg))] px-3 py-2.5"
        >
          <div className="text-xs font-medium text-[var(--ct-fg)]">No entries yet</div>
          <p className="m-0 mt-0.5 text-[11px] text-[var(--ct-muted-fg)]">
            {t("Add a {item} below to start building this list.", { item: addNoun })}
          </p>
        </div>
      ) : compactPairFields ? (
        <div className="space-y-1.5" data-testid="settings-schema-array-pairs">
          <div
            aria-hidden="true"
            className="grid grid-cols-[minmax(0,1fr)_16px_minmax(0,1fr)_28px] items-center gap-2 px-0.5 text-[11px] font-medium text-[var(--ct-muted-fg)]"
          >
            <span className="truncate">{compactPairFields[0].label}</span>
            <span />
            <span className="truncate">{compactPairFields[1].label}</span>
            <span />
          </div>
          {value.map((item, index) => (
            <div
              key={index}
              data-testid="settings-schema-array-row"
              className="grid grid-cols-[minmax(0,1fr)_16px_minmax(0,1fr)_28px] items-center gap-2"
            >
              <CompactPairInput
                parentKey={field.key}
                index={index}
                itemLabel={itemLabel}
                field={compactPairFields[0]}
                value={item[compactPairFields[0].key]}
                onChange={(next) => update(index, compactPairFields[0].key, next)}
              />
              <span className="flex items-center justify-center text-[var(--ct-muted)]" aria-hidden="true">
                <ArrowRight size={13} />
              </span>
              <CompactPairInput
                parentKey={field.key}
                index={index}
                itemLabel={itemLabel}
                field={compactPairFields[1]}
                value={item[compactPairFields[1].key]}
                onChange={(next) => update(index, compactPairFields[1].key, next)}
              />
              <Button
                variant="icon"
                size="compact"
                type="button"
                data-testid="settings-schema-array-remove"
                data-settings-field={`${field.key}.${index}`}
                aria-label={t("Remove {item} {index}", { item: addNoun, index: index + 1 })}
                title={t("Remove {item}", { item: addNoun })}
                onClick={() => remove(index)}
                className="!h-7 !min-h-7 !w-7 !px-0 text-[var(--ct-muted)] hover:text-[var(--ct-red)]"
              >
                <X size={13} aria-hidden="true" />
              </Button>
            </div>
          ))}
        </div>
      ) : (
        <div className="space-y-2.5">
          {value.map((item, index) => (
            <div
              key={index}
              className="space-y-2.5 rounded-[10px] border border-[var(--ct-border-subtle)] bg-[color-mix(in_srgb,var(--ct-fg)_2%,var(--ct-bg))] p-3"
              data-testid="settings-schema-array-row"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="text-xs font-medium text-[var(--ct-fg)]">
                  {arrayRowTitle(item, itemLabel, index)}
                </div>
                <Button
                  variant="ghost"
                  size="compact"
                  type="button"
                  data-testid="settings-schema-array-remove"
                  data-settings-field={`${field.key}.${index}`}
                  aria-label={t("Remove {title}", { title: arrayRowTitle(item, itemLabel, index) })}
                  onClick={() => remove(index)}
                  className="inline-flex items-center gap-1 text-[11px] text-[var(--ct-muted-fg)] hover:text-[var(--ct-red)]"
                >
                  <X size={12} aria-hidden="true" />
                  <span>Remove</span>
                </Button>
              </div>
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                {field.item.fields.map((subField) => {
                  const fullWidth = subField.kind === "textarea" || subField.kind === "json";
                  return (
                    <div key={subField.key} className={fullWidth ? "sm:col-span-2" : undefined}>
                      <ObjectArrayItemInput
                        parentKey={field.key}
                        index={index}
                        field={subField}
                        value={item[subField.key]}
                        onChange={(next) => update(index, subField.key, next)}
                      />
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      )}

      <div>
        <Button
          variant="ghost"
          size="compact"
          type="button"
          data-testid="settings-schema-array-add"
          data-settings-field={field.key}
          onClick={add}
          className="inline-flex items-center gap-1.5 text-xs text-[var(--ct-muted-fg)] hover:text-[var(--ct-fg)]"
        >
          <Plus size={13} aria-hidden="true" />
          <span>{t("Add {item}", { item: addNoun })}</span>
        </Button>
      </div>
    </div>
  );
}

function CompactPairInput({
  parentKey,
  index,
  itemLabel,
  field,
  value,
  onChange,
}: {
  parentKey: string;
  index: number;
  itemLabel: string;
  field: CompactPairField;
  value: unknown;
  onChange: (next: unknown) => void;
}) {
  const dataField = `${parentKey}.${index}.${field.key}`;
  const ariaLabel = `${field.label} (${itemLabel.toLowerCase()} ${index + 1})`;
  if (field.kind === "number") {
    const numberValue = typeof value === "number" ? value : field.default ?? 0;
    return (
      <NumericInput
        aria-label={ariaLabel}
        data-testid="settings-schema-array-number"
        data-settings-field={dataField}
        value={numberValue}
        min={field.min}
        max={field.max}
        onValueChange={onChange}
        className="ct-input ct-input--compact w-full"
      />
    );
  }
  const textValue = typeof value === "string" ? value : field.default ?? "";
  return (
    <input
      type="text"
      aria-label={ariaLabel}
      data-testid="settings-schema-array-input"
      data-settings-field={dataField}
      value={textValue}
      placeholder={field.placeholder ?? field.label}
      onInput={(e) => onChange(e.currentTarget.value)}
      className="ct-input ct-input--compact w-full"
    />
  );
}

function createDefaultObject(fields: ObjectArrayItemField[]): Record<string, unknown> {
  const next: Record<string, unknown> = {};
  for (const field of fields) {
    if (field.default !== undefined) {
      next[field.key] = field.default;
    } else if (field.kind === "number") {
      next[field.key] = 0;
    } else if (field.kind === "json") {
      next[field.key] = {};
    } else {
      next[field.key] = "";
    }
  }
  return next;
}

function arrayRowTitle(item: Record<string, unknown>, itemLabel: string, index: number): string {
  const name = typeof item.name === "string" ? item.name.trim() : "";
  const id = typeof item.id === "string" ? item.id.trim() : "";
  const suffix = name || id || `${itemLabel} ${index + 1}`;
  return suffix === itemLabel ? suffix : `${itemLabel}: ${suffix}`;
}

function ObjectArrayItemInput({
  parentKey,
  index,
  field,
  value,
  onChange,
}: {
  parentKey: string;
  index: number;
  field: ObjectArrayItemField;
  value: unknown;
  onChange: (next: unknown) => void;
}) {
  const dataField = `${parentKey}.${index}.${field.key}`;
  const label = <span className="block text-[11px] font-medium text-[var(--ct-muted-fg)]">{field.label}</span>;

  if (field.kind === "number") {
    const numberValue = typeof value === "number" ? value : field.default ?? 0;
    return (
      <label className="block space-y-1">
        {label}
        <NumericInput
          data-testid="settings-schema-array-number"
          data-settings-field={dataField}
          value={numberValue}
          min={field.min}
          max={field.max}
          onValueChange={onChange}
          className="ct-input ct-input--compact w-full"
        />
      </label>
    );
  }

  if (field.kind === "textarea") {
    const textValue = typeof value === "string" ? value : field.default ?? "";
    return (
      <label className="block space-y-1">
        {label}
        <textarea
          data-testid="settings-schema-array-textarea"
          data-settings-field={dataField}
          value={textValue}
          placeholder={field.placeholder}
          rows={4}
          onInput={(e) => onChange(e.currentTarget.value)}
          className="ct-input w-full resize-y py-1.5"
        />
      </label>
    );
  }

  if (field.kind === "json") {
    return (
      <JsonObjectInput
        dataField={dataField}
        field={field}
        value={isRecord(value) ? value : field.default ?? {}}
        onChange={onChange}
      />
    );
  }

  const textValue = typeof value === "string" ? value : field.default ?? "";
  return (
    <label className="block space-y-1">
      {label}
      <input
        type="text"
        data-testid="settings-schema-array-input"
        data-settings-field={dataField}
        value={textValue}
        placeholder={field.placeholder}
        onInput={(e) => onChange(e.currentTarget.value)}
        className="ct-input ct-input--compact w-full"
      />
    </label>
  );
}

function JsonObjectInput({
  dataField,
  field,
  value,
  onChange,
}: {
  dataField: string;
  field: Extract<ObjectArrayItemField, { kind: "json" }>;
  value: Record<string, unknown>;
  onChange: (next: unknown) => void;
}) {
  const [draft, setDraft] = useState(() => JSON.stringify(value, null, 2));
  const [error, setError] = useState<string | null>(null);
  const valueKey = JSON.stringify(value);

  useEffect(() => {
    setDraft(JSON.stringify(value, null, 2));
    setError(null);
  }, [valueKey]);

  return (
    <label className="block space-y-1">
      <div className="text-[11px] font-medium text-[var(--ct-muted-fg)]">{field.label}</div>
      <textarea
        data-testid="settings-schema-array-json"
        data-settings-field={dataField}
        value={draft}
        rows={3}
        onInput={(e) => {
          const nextDraft = e.currentTarget.value;
          setDraft(nextDraft);
          try {
            const parsed = JSON.parse(nextDraft) as unknown;
            if (!isRecord(parsed)) {
              setError(t("JSON must be an object"));
              return;
            }
            setError(null);
            onChange(parsed);
          } catch {
            setError(t("Invalid JSON"));
          }
        }}
        className="ct-input ct-input--mono w-full resize-y py-1.5"
      />
      {error && <div className="text-[11px] text-[var(--ct-red)]">{error}</div>}
      {!error && field.description && <div className="text-[11px] text-[var(--ct-muted-fg)]">{field.description}</div>}
    </label>
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function ToggleField({
  label,
  description,
  checked,
  onChange,
}: {
  label: string;
  description?: string;
  checked: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <div className="flex items-start justify-between gap-3" data-testid="settings-schema-toggle-row">
      <div className="min-w-0 flex-1">
        <div className="text-[12.5px] font-medium text-[var(--ct-fg)]">{label}</div>
        {description && (
          <div className="mt-0.5 text-[11px] leading-relaxed text-[var(--ct-muted-fg)]">{description}</div>
        )}
      </div>
      <LiquidToggle
        data-testid="settings-schema-toggle"
        aria-label={label}
        checked={checked}
        onCheckedChange={onChange}
        className="flex-shrink-0"
      />
    </div>
  );
}

function InfoField({
  title,
  body,
  level,
}: {
  title?: string;
  body: string;
  level: "info" | "warn" | "error";
}) {
  const colors: Record<typeof level, string> = {
    info: "text-[var(--ct-muted-fg)]",
    warn: "text-[var(--ct-yellow)]",
    error: "text-[var(--ct-red)]",
  };
  return (
    <div className={`text-[11px] ${colors[level]} leading-relaxed`} data-testid="settings-schema-info" data-settings-level={level}>
      {title && <div className="font-medium mb-1">{title}</div>}
      <div className="whitespace-pre-wrap">{body}</div>
    </div>
  );
}

function PathLinkField({ label, path }: { label: string; path: string }) {
  const onClick = useCallback(() => {
    nativeBridge.openFolder(path).catch(() => {});
  }, [path]);
  return (
    <div className="flex min-w-0 items-center gap-3 text-[11px] text-[var(--ct-muted)]" data-testid="settings-schema-path-link">
      <span className="flex-none">{label}</span>
      <code className="ct-text-mono min-w-0 flex-1 truncate text-[var(--ct-muted-fg)]" title={path}>{path}</code>
      <Button variant="ghost" size="compact" onClick={onClick} className="flex-none" data-testid="settings-schema-open-folder">
        Open folder
      </Button>
    </div>
  );
}

function BadgeField({
  queryCommand,
  queryArgs,
  variants,
}: {
  queryCommand: string;
  queryArgs?: Extract<SettingField, { kind: "badge" }>["query_args"];
  variants: BadgeVariant[];
}) {
  const [variant, setVariant] = useState<BadgeVariant | null>(null);
  // Serialize args for stable dependency tracking. Plain object refs flip every render even when contents don't change.
  const argsKey = JSON.stringify(queryArgs ?? null);
  const variantsKey = JSON.stringify(variants);

  useEffect(() => {
    let active = true;
    const args = argsKey === "null" ? undefined : (JSON.parse(argsKey) as Record<string, unknown>);
    invoke(queryCommand, args)
      .then((result) => {
        if (!active) return;
        const id = mapQueryResultToVariantId(result);
        const match = variants.find((v) => v.id === id) ?? null;
        setVariant(match);
      })
      .catch(() => {
        if (active) setVariant(null);
      });
    return () => {
      active = false;
    };
  }, [queryCommand, argsKey, variantsKey]);

  if (!variant) return null;
  return (
    <Chip
      variant={badgeVariant(variant.style)}
      data-testid="settings-schema-badge"
      className="text-[9px]"
    >
      {variant.label}
    </Chip>
  );
}

function badgeVariant(style: BadgeStyle): ChipVariant {
  if (style === "green") return "success";
  if (style === "red") return "danger";
  if (style === "orange") return "warning";
  return "muted";
}
