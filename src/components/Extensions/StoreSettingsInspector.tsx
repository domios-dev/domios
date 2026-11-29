import { useId, useState, type ReactNode } from "react";
import { ArrowRight, Info, Plus, X } from "lucide-react";
import type { SettingField } from "../../lib/types";
import { LiquidToggle } from "../shared/LiquidToggle";
import { NumericInput } from "../shared/NumericInput";
import type { CatalogEntry } from "./pluginCatalog";
import { sanitizeStoreCopy } from "./storeModel";

type ArrayField = Extract<SettingField, { kind: "array" }>;
type ArrayItemField = ArrayField["item"]["fields"][number];
type PairField = Extract<ArrayItemField, { kind: "text" | "number" }>;

const TRANSCRIBER_MODEL_OPTIONS: ReadonlyArray<[string, string]> = [
  ["tiny", "Tiny · fastest, basic"],
  ["base", "Base · fast, lightweight"],
  ["small", "Small · multilingual, balanced"],
  ["medium", "Medium · high accuracy"],
  ["large-v3", "Large v3 · highest accuracy"],
  ["large-v3-turbo", "Large v3 Turbo · fast, high accuracy"],
];

const TRANSCRIBER_LANGUAGE_OPTIONS: ReadonlyArray<[string, string]> = [
  ["auto", "Automatic"],
  ["en", "English"],
  ["es", "Spanish"],
  ["fr", "French"],
  ["de", "German"],
  ["ru", "Russian"],
  ["uk", "Ukrainian"],
  ["zh", "Chinese"],
  ["ja", "Japanese"],
  ["ko", "Korean"],
  ["pt", "Portuguese"],
  ["it", "Italian"],
  ["pl", "Polish"],
];

const MODEL_LABEL_MAP: Readonly<Record<string, string>> = Object.fromEntries(TRANSCRIBER_MODEL_OPTIONS);
const LANGUAGE_LABEL_MAP: Readonly<Record<string, string>> = Object.fromEntries(TRANSCRIBER_LANGUAGE_OPTIONS);

function humanizeSelectOption(fieldKey: string, id: string, rawLabel: string): string {
  const key = fieldKey.toLowerCase();
  if (key === "model" && MODEL_LABEL_MAP[id.toLowerCase()]) {
    return MODEL_LABEL_MAP[id.toLowerCase()];
  }
  if (key === "language") {
    if (id === "" || id.toLowerCase() === "auto") return "Automatic";
    if (LANGUAGE_LABEL_MAP[id.toLowerCase()]) return LANGUAGE_LABEL_MAP[id.toLowerCase()];
  }
  return sanitizeStoreCopy(rawLabel) || id;
}

function splitHelperAndRule(raw: string | undefined): { shortHelper: string | null; longRule: string | null } {
  const cleaned = sanitizeStoreCopy(raw);
  if (!cleaned) return { shortHelper: null, longRule: null };
  if (cleaned.length <= 78 && !/case-insensitive|longest phrase/i.test(cleaned)) {
    return { shortHelper: cleaned, longRule: null };
  }
  const sentences = cleaned.match(/[^.!?]+[.!?]+|[^.!?]+$/g)?.map((s) => s.trim()).filter(Boolean) ?? [cleaned];
  if (sentences.length > 1 && sentences[0].length <= 78) {
    return { shortHelper: sentences[0], longRule: sentences.slice(1).join(" ") };
  }
  return { shortHelper: null, longRule: cleaned };
}

function InfoTooltip({ text, label }: { text: string; label: string }) {
  const [open, setOpen] = useState(false);
  return (
    <span className="store-info-tip-wrap">
      <button
        type="button"
        className="store-info-tip-btn"
        aria-label={`More info about ${label}`}
        aria-expanded={open}
        title={text}
        onClick={() => setOpen((prev) => !prev)}
      >
        <Info size={13} strokeWidth={1.8} aria-hidden="true" />
      </button>
      {open && (
        <span className="store-info-tip-pop" role="note">
          {text}
        </span>
      )}
    </span>
  );
}

function isPairFields(fields: readonly ArrayItemField[]): fields is readonly [PairField, PairField] {
  return fields.length === 2 && fields.every((sub) => sub.kind === "text" || sub.kind === "number");
}

function knownEnumOptionsForText(entry: CatalogEntry, fieldKey: string, currentValue: string): ReadonlyArray<[string, string]> | null {
  const isTranscriber = entry.capabilities?.transcriber === true || entry.id.toLowerCase() === "transcriber";
  if (!isTranscriber) return null;
  const key = fieldKey.toLowerCase();
  if (key === "model") {
    const hasCurrent = !currentValue || TRANSCRIBER_MODEL_OPTIONS.some(([id]) => id === currentValue);
    return hasCurrent ? TRANSCRIBER_MODEL_OPTIONS : [...TRANSCRIBER_MODEL_OPTIONS, [currentValue, currentValue]];
  }
  if (key === "language") {
    const hasCurrent = !currentValue || TRANSCRIBER_LANGUAGE_OPTIONS.some(([id]) => id === currentValue);
    return hasCurrent ? TRANSCRIBER_LANGUAGE_OPTIONS : [...TRANSCRIBER_LANGUAGE_OPTIONS, [currentValue, currentValue]];
  }
  return null;
}

export function StoreSettingsInspector({
  entry,
  schema,
  values,
  onSave,
  headerAction,
}: {
  entry: CatalogEntry;
  schema: readonly SettingField[];
  values: Record<string, unknown>;
  onSave: (pluginId: string, patch: Record<string, unknown>) => Promise<void>;
  headerAction?: ReactNode;
}) {
  const [saveError, setSaveError] = useState<{ message: string; patch: Record<string, unknown> } | null>(null);
  const [retrying, setRetrying] = useState(false);

  const commit = async (patch: Record<string, unknown>) => {
    setSaveError(null);
    try {
      await onSave(entry.id, patch);
    } catch (err) {
      setSaveError({ message: err instanceof Error ? err.message : String(err), patch });
    }
  };

  const retrySave = async () => {
    if (!saveError || retrying) return;
    setRetrying(true);
    try {
      await onSave(entry.id, saveError.patch);
      setSaveError(null);
    } catch (err) {
      setSaveError({ message: err instanceof Error ? err.message : String(err), patch: saveError.patch });
    } finally {
      setRetrying(false);
    }
  };

  const startsWithSection = schema.length > 0 && schema[0].kind === "section";

  return (
    <div className="store-inspector" data-testid="extensions-settings" data-plugin-id={entry.id}>
      {!startsWithSection && (
        <div className="store-inspector-group-head is-first">
          <h4 className="store-inspector-group-title">Settings</h4>
          {headerAction}
        </div>
      )}

      {saveError && (
        <div className="store-inspector-error" role="alert">
          <span>{saveError.message}</span>
          <button type="button" className="store-btn-sec" disabled={retrying} onClick={() => void retrySave()}>
            Retry
          </button>
        </div>
      )}

      <InspectorFields
        entry={entry}
        fields={schema}
        values={values}
        onCommit={(patch) => void commit(patch)}
        firstSectionAction={startsWithSection ? headerAction : undefined}
      />
    </div>
  );
}

function InspectorFields({
  entry,
  fields,
  values,
  onCommit,
  firstSectionAction,
}: {
  entry: CatalogEntry;
  fields: readonly SettingField[];
  values: Record<string, unknown>;
  onCommit: (patch: Record<string, unknown>) => void;
  firstSectionAction?: ReactNode;
}) {
  let consumedFirstAction = false;
  return (
    <>
      {fields.map((field, index) => {
        if (field.kind === "section") {
          const isFirst = !consumedFirstAction && Boolean(firstSectionAction);
          if (isFirst) consumedFirstAction = true;
          const desc = sanitizeStoreCopy(field.description);
          const bodyFields = field.fields.filter((sub) => sub.kind !== "badge" && sub.kind !== "path_link");
          return (
            <section
              key={`sec-${field.title}-${index}`}
              className={`store-inspector-group${isFirst ? " is-first" : ""}`}
              data-testid="settings-schema-section"
            >
              <div className="store-inspector-group-head">
                <h4 className="store-inspector-group-title">{sanitizeStoreCopy(field.title)}</h4>
                {isFirst ? firstSectionAction : null}
              </div>
              {desc && <p className="store-inspector-group-desc">{desc}</p>}
              <div className="store-inspector-rows">
                <InspectorFields
                  entry={entry}
                  fields={bodyFields}
                  values={values}
                  onCommit={onCommit}
                />
              </div>
            </section>
          );
        }

        if (field.kind === "when") {
          const dependent = values[field.field];
          if (JSON.stringify(dependent) !== JSON.stringify(field.equals)) return null;
          return (
            <InspectorFields
              key={`when-${field.field}-${index}`}
              entry={entry}
              fields={field.then}
              values={values}
              onCommit={onCommit}
            />
          );
        }

        return (
          <InspectorField
            key={"key" in field ? `${field.kind}-${field.key}` : `${field.kind}-${index}`}
            entry={entry}
            field={field}
            values={values}
            onCommit={onCommit}
          />
        );
      })}
    </>
  );
}

function InspectorField({
  entry,
  field,
  values,
  onCommit,
}: {
  entry: CatalogEntry;
  field: SettingField;
  values: Record<string, unknown>;
  onCommit: (patch: Record<string, unknown>) => void;
}) {
  const fieldId = useId();

  switch (field.kind) {
    case "toggle": {
      const checked = (values[field.key] as boolean | undefined) ?? field.default;
      const { shortHelper, longRule } = splitHelperAndRule(field.description);
      return (
        <div className="store-inspector-inline-row" data-testid="settings-schema-toggle-row" data-settings-field={field.key}>
          <div className="store-inspector-inline-label-col">
            <div className="store-inspector-label-line">
              <span className="store-inspector-label">{sanitizeStoreCopy(field.label)}</span>
              {longRule && <InfoTooltip text={longRule} label={field.label} />}
            </div>
            {shortHelper && <span className="store-inspector-helper">{shortHelper}</span>}
          </div>
          <LiquidToggle
            data-testid="settings-schema-toggle"
            aria-label={field.label}
            checked={checked}
            onCheckedChange={(next) => onCommit({ [field.key]: next })}
            className="flex-shrink-0"
          />
        </div>
      );
    }

    case "select": {
      const current = (values[field.key] as string | undefined) ?? field.default ?? "";
      const { shortHelper, longRule } = splitHelperAndRule(field.description);
      const options = field.options.map(([id, label]) => [id, humanizeSelectOption(field.key, id, label)] as const);
      return (
        <div className="store-inspector-inline-row" data-testid="settings-schema-field" data-settings-field={field.key}>
          <div className="store-inspector-inline-label-col">
            <div className="store-inspector-label-line">
              <label htmlFor={fieldId} className="store-inspector-label">
                {sanitizeStoreCopy(field.label)}
              </label>
              {longRule && <InfoTooltip text={longRule} label={field.label} />}
            </div>
            {shortHelper && <span className="store-inspector-helper">{shortHelper}</span>}
          </div>
          <select
            id={fieldId}
            data-testid="settings-schema-select"
            data-settings-field={field.key}
            value={current}
            onChange={(event) => onCommit({ [field.key]: event.target.value })}
            className="store-inspector-select"
          >
            {options.map(([id, label]) => (
              <option key={id} value={id}>
                {label}
              </option>
            ))}
          </select>
        </div>
      );
    }

    case "text": {
      const current = (values[field.key] as string | undefined) ?? field.default ?? "";
      const { shortHelper, longRule } = splitHelperAndRule(field.description);
      const enumOptions = knownEnumOptionsForText(entry, field.key, current);
      if (enumOptions) {
        return (
          <div className="store-inspector-inline-row" data-testid="settings-schema-field" data-settings-field={field.key}>
            <div className="store-inspector-inline-label-col">
              <div className="store-inspector-label-line">
                <label htmlFor={fieldId} className="store-inspector-label">
                  {sanitizeStoreCopy(field.label)}
                </label>
                {longRule && <InfoTooltip text={longRule} label={field.label} />}
              </div>
              {shortHelper && <span className="store-inspector-helper">{shortHelper}</span>}
            </div>
            <select
              id={fieldId}
              data-testid="settings-schema-select"
              data-settings-field={field.key}
              value={current || enumOptions[0][0]}
              onChange={(event) => onCommit({ [field.key]: event.target.value })}
              className="store-inspector-select"
            >
              {enumOptions.map(([id, label]) => (
                <option key={id} value={id}>
                  {label}
                </option>
              ))}
            </select>
          </div>
        );
      }
      return (
        <div className="store-inspector-stack-row" data-testid="settings-schema-field" data-settings-field={field.key}>
          <div className="store-inspector-label-line">
            <label htmlFor={fieldId} className="store-inspector-label">
              {sanitizeStoreCopy(field.label)}
            </label>
            {longRule && <InfoTooltip text={longRule} label={field.label} />}
          </div>
          <input
            id={fieldId}
            type="text"
            data-testid="settings-schema-text"
            data-settings-field={field.key}
            value={current}
            placeholder={sanitizeStoreCopy(field.placeholder)}
            onChange={(event) => onCommit({ [field.key]: event.target.value })}
            className="store-inspector-input"
          />
          {shortHelper && <span className="store-inspector-helper">{shortHelper}</span>}
        </div>
      );
    }

    case "number": {
      const current = (values[field.key] as number | undefined) ?? field.default ?? 0;
      const { shortHelper, longRule } = splitHelperAndRule(field.description);
      return (
        <div className="store-inspector-stack-row" data-testid="settings-schema-field" data-settings-field={field.key}>
          <div className="store-inspector-label-line">
            <label htmlFor={fieldId} className="store-inspector-label">
              {sanitizeStoreCopy(field.label)}
            </label>
            {longRule && <InfoTooltip text={longRule} label={field.label} />}
          </div>
          <NumericInput
            id={fieldId}
            data-testid="settings-schema-number"
            data-settings-field={field.key}
            value={current}
            min={field.min}
            max={field.max}
            onValueChange={(next) => onCommit({ [field.key]: next })}
            className="store-inspector-input"
          />
          {shortHelper && <span className="store-inspector-helper">{shortHelper}</span>}
        </div>
      );
    }

    case "array": {
      const stored = values[field.key];
      const list = Array.isArray(stored) ? (stored as Record<string, unknown>[]) : field.default ?? [];
      return (
        <FlatArrayField
          field={field}
          value={list}
          onChange={(next) => onCommit({ [field.key]: next })}
        />
      );
    }

    case "api_key":
      return (
        <div className="store-inspector-stack-row" data-testid="settings-schema-api-key" data-settings-field={field.env_var}>
          <span className="store-inspector-label">{sanitizeStoreCopy(field.label)}</span>
          <span className="store-inspector-helper">
            Configured via <code>{field.env_var}</code>
          </span>
        </div>
      );

    case "info": {
      const body = sanitizeStoreCopy(field.body);
      if (!body) return null;
      return (
        <div className="store-inspector-info" data-testid="settings-schema-info" data-settings-level={field.level}>
          {field.title && <div className="store-inspector-label">{sanitizeStoreCopy(field.title)}</div>}
          <p className="store-inspector-helper">{body}</p>
        </div>
      );
    }

    default:
      return null;
  }
}

function createDefaultItem(fields: readonly ArrayItemField[]): Record<string, unknown> {
  const next: Record<string, unknown> = {};
  for (const field of fields) {
    if (field.default !== undefined) next[field.key] = field.default;
    else if (field.kind === "number") next[field.key] = 0;
    else if (field.kind === "json") next[field.key] = {};
    else next[field.key] = "";
  }
  return next;
}

function fieldPlaceholder(field: ArrayItemField): string | undefined {
  return "placeholder" in field ? field.placeholder : undefined;
}

function FlatArrayField({
  field,
  value,
  onChange,
}: {
  field: ArrayField;
  value: Record<string, unknown>[];
  onChange: (next: Record<string, unknown>[]) => void;
}) {
  const itemLabel = field.item_label ?? "replacement";
  const noun = itemLabel.toLowerCase();
  const pluralNoun = noun.endsWith("s") ? noun : `${noun}s`;
  const pairFields = isPairFields(field.item.fields) ? field.item.fields : null;
  const { shortHelper, longRule } = splitHelperAndRule(field.description);

  const add = () => onChange([...value, createDefaultItem(field.item.fields)]);
  const remove = (index: number) => onChange(value.filter((_, i) => i !== index));
  const update = (index: number, key: string, nextValue: unknown) => {
    onChange(value.map((item, i) => (i === index ? { ...item, [key]: nextValue } : item)));
  };

  return (
    <div className="store-inspector-array" data-testid="settings-schema-array" data-settings-field={field.key}>
      <div className="store-inspector-label-line">
        <span className="store-inspector-label">{sanitizeStoreCopy(field.label)}</span>
        {longRule && <InfoTooltip text={longRule} label={field.label} />}
      </div>
      {shortHelper && <span className="store-inspector-helper">{shortHelper}</span>}

      {value.length === 0 ? (
        <p className="store-inspector-array-empty" data-testid="settings-schema-array-empty">
          No {pluralNoun} yet.
        </p>
      ) : pairFields ? (
        <div className="store-inspector-pair-list" data-testid="settings-schema-array-pairs">
          {value.map((item, index) => (
            <div key={index} className="store-inspector-pair-row" data-testid="settings-schema-array-row">
              <input
                type="text"
                aria-label={`${pairFields[0].label} (${noun} ${index + 1})`}
                data-testid="settings-schema-array-input"
                data-settings-field={`${field.key}.${index}.${pairFields[0].key}`}
                value={typeof item[pairFields[0].key] === "string" ? (item[pairFields[0].key] as string) : ""}
                placeholder={fieldPlaceholder(pairFields[0]) ?? pairFields[0].label}
                onChange={(event) => update(index, pairFields[0].key, event.target.value)}
                className="store-inspector-input"
              />
              <span className="store-inspector-pair-arrow" aria-hidden="true">
                <ArrowRight size={13} />
              </span>
              <input
                type="text"
                aria-label={`${pairFields[1].label} (${noun} ${index + 1})`}
                data-testid="settings-schema-array-input"
                data-settings-field={`${field.key}.${index}.${pairFields[1].key}`}
                value={typeof item[pairFields[1].key] === "string" ? (item[pairFields[1].key] as string) : ""}
                placeholder={fieldPlaceholder(pairFields[1]) ?? pairFields[1].label}
                onChange={(event) => update(index, pairFields[1].key, event.target.value)}
                className="store-inspector-input"
              />
              <button
                type="button"
                className="store-inspector-remove-btn"
                data-testid="settings-schema-array-remove"
                data-settings-field={`${field.key}.${index}`}
                aria-label={`Remove ${noun} ${index + 1}`}
                title={`Remove ${noun}`}
                onClick={() => remove(index)}
              >
                <X size={13} aria-hidden="true" />
              </button>
            </div>
          ))}
        </div>
      ) : (
        <div className="store-inspector-item-list">
          {value.map((item, index) => (
            <div key={index} className="store-inspector-item-row" data-testid="settings-schema-array-row">
              <div className="store-inspector-item-fields">
                {field.item.fields.map((sub) => (
                  <label key={sub.key} className="store-inspector-stack-row">
                    <span className="store-inspector-helper">{sub.label}</span>
                    <input
                      type="text"
                      data-testid="settings-schema-array-input"
                      data-settings-field={`${field.key}.${index}.${sub.key}`}
                      value={typeof item[sub.key] === "string" ? (item[sub.key] as string) : ""}
                      placeholder={fieldPlaceholder(sub)}
                      onChange={(event) => update(index, sub.key, event.target.value)}
                      className="store-inspector-input"
                    />
                  </label>
                ))}
              </div>
              <button
                type="button"
                className="store-inspector-remove-btn"
                data-testid="settings-schema-array-remove"
                data-settings-field={`${field.key}.${index}`}
                aria-label={`Remove ${noun} ${index + 1}`}
                onClick={() => remove(index)}
              >
                <X size={13} aria-hidden="true" />
              </button>
            </div>
          ))}
        </div>
      )}

      <button
        type="button"
        className="store-inspector-add-btn"
        data-testid="settings-schema-array-add"
        data-settings-field={field.key}
        onClick={add}
      >
        <Plus size={13} aria-hidden="true" />
        <span>Add {noun}</span>
      </button>
    </div>
  );
}
