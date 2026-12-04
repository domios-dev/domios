import React, { useEffect, useMemo, useState } from 'react';
import { IconMessagePlus } from '@tabler/icons-react';
import {
  ALLOWED_OVERLAY_FONTS,
  NAMED_OVERLAY_POSITIONS,
  type NamedOverlayPosition,
  type OverlayParamDef,
} from '../../shared/schema';
import './overlays.css';

export interface OverlayParamsPanelProps {
  /** Stable domain ID (clip.id or effectRegion.id) for accessibility / test IDs */
  targetId: string;
  params: readonly OverlayParamDef[];
  values: Record<string, unknown>;
  onChangeParam?: (key: string, value: unknown) => void | Promise<unknown>;
  disabled?: boolean;
  /** Agent-first read-only mode: shows key/value rows + "Changed from <default>" tooltip + "Ask to change" */
  readOnly?: boolean;
  onAskToChange?: () => void;
}

const POSITION_LABELS: Record<NamedOverlayPosition, string> = {
  'bottom-center': 'Bottom center',
  'bottom-left': 'Bottom left',
  'bottom-right': 'Bottom right',
  'top-center': 'Top center',
  'top-left': 'Top left',
  'top-right': 'Top right',
  center: 'Center',
};

export function toSentenceCaseLabel(raw: string): string {
  const spaced = raw
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ');
  if (!spaced) return '';
  const words = spaced.split(/\s+/);
  return words
    .map((word, idx) => {
      // Keep uppercase acronyms like RGB, HTML, CSS, FPS, 2D, 3D intact
      if (/^[A-Z0-9]{2,}$/.test(word) && /[A-Z]/.test(word)) {
        return word;
      }
      if (idx === 0) {
        return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
      }
      return word.toLowerCase();
    })
    .join(' ');
}

function clampNum(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function normalizeHexColor(raw: unknown, fallback = '#f8fafc'): string {
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw.trim();
  if (/^#[0-9a-fA-F]{6}$/.test(trimmed)) return trimmed.toLowerCase();
  if (/^#[0-9a-fA-F]{3}$/.test(trimmed)) {
    const [, r, g, b] = trimmed;
    return `#${r}${r}${g}${g}${b}${b}`.toLowerCase();
  }
  return fallback;
}

function parsePositionValue(raw: unknown): {
  mode: NamedOverlayPosition | 'custom';
  x: number;
  y: number;
} {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const obj = raw as { x?: unknown; y?: unknown };
    const x = typeof obj.x === 'number' && Number.isFinite(obj.x) ? clampNum(obj.x, 0.05, 0.95) : 0.5;
    const y = typeof obj.y === 'number' && Number.isFinite(obj.y) ? clampNum(obj.y, 0.08, 0.92) : 0.85;
    return { mode: 'custom', x: Number(x.toFixed(2)), y: Number(y.toFixed(2)) };
  }
  const str = typeof raw === 'string' ? raw : 'bottom-center';
  if ((NAMED_OVERLAY_POSITIONS as readonly string[]).includes(str)) {
    return { mode: str as NamedOverlayPosition, x: 0.5, y: 0.85 };
  }
  return { mode: 'bottom-center', x: 0.5, y: 0.85 };
}

export function isOverlayParamChanged(def: OverlayParamDef, currentVal: unknown): boolean {
  if (currentVal === undefined) return false;
  switch (def.type) {
    case 'color': {
      const cur = normalizeHexColor(currentVal, '');
      const base = normalizeHexColor(def.default, '');
      return Boolean(cur) && cur !== base;
    }
    case 'number':
    case 'duration': {
      const cur = typeof currentVal === 'number' ? currentVal : Number(currentVal);
      const base = typeof def.default === 'number' ? def.default : Number(def.default);
      if (!Number.isFinite(cur) || !Number.isFinite(base)) return false;
      return Math.abs(cur - base) > 1e-6;
    }
    case 'bool':
      return Boolean(currentVal) !== Boolean(def.default);
    case 'position': {
      const cur = parsePositionValue(currentVal);
      const base = parsePositionValue(def.default);
      if (cur.mode !== base.mode) return true;
      if (cur.mode === 'custom') {
        return Math.abs(cur.x - base.x) > 1e-6 || Math.abs(cur.y - base.y) > 1e-6;
      }
      return false;
    }
    case 'text':
    case 'enum':
    case 'font':
    default:
      return String(currentVal ?? '') !== String(def.default ?? '');
  }
}

interface OverlayColorControlProps {
  inputId: string;
  label: string;
  hexVal: string;
  disabled: boolean;
  onCommit: (hex: string) => void;
}

const OverlayColorControl: React.FC<OverlayColorControlProps> = ({
  inputId,
  label,
  hexVal,
  disabled,
  onCommit,
}) => {
  const [draft, setDraft] = useState(hexVal);

  useEffect(() => {
    setDraft(hexVal);
  }, [hexVal]);

  const tryCommitText = (raw: string, revertIfInvalid: boolean) => {
    const trimmed = raw.trim();
    const withHash = trimmed.startsWith('#') ? trimmed : `#${trimmed}`;
    if (/^#[0-9a-fA-F]{6}$/.test(withHash)) {
      const norm = withHash.toLowerCase();
      setDraft(norm);
      if (norm !== hexVal) onCommit(norm);
      return;
    }
    if (revertIfInvalid && /^#[0-9a-fA-F]{3}$/.test(withHash)) {
      const norm = normalizeHexColor(withHash, hexVal);
      setDraft(norm);
      if (norm !== hexVal) onCommit(norm);
      return;
    }
    if (revertIfInvalid) {
      setDraft(hexVal);
    }
  };

  return (
    <div className="vs-overlay-color-wrap">
      <label
        className={`vs-overlay-color-swatch-btn${disabled ? ' is-disabled' : ''}`}
        style={{ backgroundColor: hexVal }}
        title={`Pick ${label.toLowerCase()}`}
      >
        <input
          type="color"
          aria-label={`${label} color picker`}
          className="vs-overlay-color-native"
          disabled={disabled}
          value={hexVal}
          onChange={(e) => {
            const next = e.target.value.toLowerCase();
            setDraft(next);
            onCommit(next);
          }}
        />
      </label>
      <input
        id={inputId}
        type="text"
        className="vs-input vs-mono vs-overlay-color-hex"
        disabled={disabled}
        value={draft}
        aria-label={`${label} hex value`}
        onChange={(e) => {
          const val = e.target.value;
          setDraft(val);
          tryCommitText(val, false);
        }}
        onBlur={() => tryCommitText(draft, true)}
      />
    </div>
  );
};

function formatOverlayParamDisplayValue(def: OverlayParamDef, rawVal: unknown): string {
  const val = rawVal !== undefined ? rawVal : def.default;
  switch (def.type) {
    case 'bool':
      return Boolean(val) ? 'Yes' : 'No';
    case 'enum': {
      const s = typeof val === 'string' ? val : String(val ?? '');
      const opt = (def.options ?? []).find((o) => o.value === s);
      return opt?.label || s;
    }
    case 'color':
      return normalizeHexColor(val, normalizeHexColor(def.default, '#f8fafc'));
    case 'position': {
      const p = parsePositionValue(val);
      return p.mode === 'custom' ? `${p.x}, ${p.y}` : POSITION_LABELS[p.mode];
    }
    case 'number':
    case 'duration': {
      const min = def.min ?? 0;
      const max = def.max ?? (def.type === 'duration' ? 10 : 100);
      const numVal =
        typeof val === 'number' && Number.isFinite(val)
          ? val
          : typeof def.default === 'number'
            ? def.default
            : min;
      const isNormalizedOpacity =
        def.type === 'number' &&
        min >= 0 &&
        max <= 1 &&
        max > min &&
        /(opacity|alpha)/i.test(`${def.key} ${def.label ?? ''}`);
      if (isNormalizedOpacity) return `${Math.round(numVal * 100)}%`;
      const unit = def.unit ?? (def.type === 'duration' ? 's' : '');
      return unit ? `${numVal}${unit}` : String(numVal);
    }
    case 'font':
    case 'text':
    default:
      return String(val ?? '');
  }
}

export const OverlayParamsPanel: React.FC<OverlayParamsPanelProps> = ({
  targetId,
  params,
  values,
  onChangeParam,
  disabled = false,
  readOnly = true,
  onAskToChange,
}) => {
  const safeOnChangeParam = onChangeParam ?? (() => {});
  const groups = useMemo(() => {
    const map = new Map<string, OverlayParamDef[]>();
    for (const def of params) {
      const groupName = def.group?.trim() || '';
      const list = map.get(groupName) ?? [];
      list.push(def);
      map.set(groupName, list);
    }
    return Array.from(map.entries()).map(([name, items]) => ({ name, items }));
  }, [params]);

  if (params.length === 0) {
    return (
      <p className="vs-muted m-0 text-[12px]">
        No parameters declared for this item.
      </p>
    );
  }

  if (readOnly) {
    return (
      <div
        className="vs-overlay-params"
        data-testid={`declared-params-panel-${targetId}`}
        data-agent-id={`${targetId}:params`}
      >
        {groups.map((group, gIdx) => (
          <div
            key={group.name || `group-${gIdx}`}
            className="vs-overlay-param-group"
          >
            {group.name && (
              <div className="vs-overlay-group-title">{toSentenceCaseLabel(group.name)}</div>
            )}
            <div className="vs-ro-kv-list">
              {group.items.map((def) => {
                const rawVal = values[def.key] !== undefined ? values[def.key] : def.default;
                const changed = isOverlayParamChanged(def, values[def.key]);
                const displayLabel = toSentenceCaseLabel(def.label || def.key);
                const displayVal = formatOverlayParamDisplayValue(def, rawVal);
                const defaultDisplay = formatOverlayParamDisplayValue(def, def.default);
                const isMonoVal =
                  def.type === 'color' || def.type === 'number' || def.type === 'duration';
                return (
                  <div
                    key={def.key}
                    className="vs-ro-kv-row"
                    data-testid={`overlay-param-row-${def.key}`}
                    data-param-changed={changed ? 'true' : 'false'}
                  >
                    <span className="vs-ro-kv-key flex items-center gap-1">
                      <span title={def.description || displayLabel}>{displayLabel}</span>
                      {changed && (
                        <span
                          className="vs-overlay-param-changed"
                          data-testid={`overlay-param-changed-${def.key}`}
                          title={`Changed from ${defaultDisplay}`}
                        >
                          · changed
                        </span>
                      )}
                    </span>
                    <span
                      className={`vs-ro-kv-val flex items-center gap-1.5${isMonoVal ? ' vs-mono' : ''}`}
                      title={displayVal}
                    >
                      {def.type === 'color' && (
                        <span
                          aria-hidden="true"
                          style={{
                            display: 'inline-block',
                            width: '10px',
                            height: '10px',
                            borderRadius: '2px',
                            backgroundColor: displayVal,
                            border: '1px solid var(--vs-border-subtle)',
                            flexShrink: 0,
                          }}
                        />
                      )}
                      <span>{displayVal}</span>
                    </span>
                  </div>
                );
              })}
            </div>
          </div>
        ))}
        {onAskToChange && (
          <div className="pt-1">
            <button
              type="button"
              className="vs-btn"
              data-testid={`overlay-ask-change-${targetId}`}
              onClick={onAskToChange}
            >
              <IconMessagePlus size={13} stroke={1.75} />
              <span>Ask to change</span>
            </button>
          </div>
        )}
      </div>
    );
  }

  return (
    <div
      className="vs-overlay-params"
      data-testid={`declared-params-panel-${targetId}`}
      data-agent-id={`${targetId}:params`}
    >
      {groups.map((group, gIdx) => (
        <div
          key={group.name || `group-${gIdx}`}
          className="vs-overlay-param-group"
        >
          {group.name && (
            <div className="vs-overlay-group-title">{toSentenceCaseLabel(group.name)}</div>
          )}

          {group.items.map((def) => {
            const rawVal = values[def.key] !== undefined ? values[def.key] : def.default;
            const changed = isOverlayParamChanged(def, values[def.key]);
            const displayLabel = toSentenceCaseLabel(def.label || def.key);
            const inputId = `vs-param-${targetId}-${def.key}`;

            const renderLabel = (asSpan = false, extraStyle?: React.CSSProperties) => (
              <div className="vs-overlay-param-label-wrap" style={extraStyle}>
                {asSpan ? (
                  <span
                    className="vs-overlay-param-label"
                    title={def.description || displayLabel}
                  >
                    {displayLabel}
                  </span>
                ) : (
                  <label
                    htmlFor={inputId}
                    className="vs-overlay-param-label"
                    title={def.description || displayLabel}
                  >
                    {displayLabel}
                  </label>
                )}
                {changed && (
                  <span
                    className="vs-overlay-param-changed"
                    data-testid={`overlay-param-changed-${def.key}`}
                  >
                    · changed
                  </span>
                )}
              </div>
            );

            if (def.type === 'text') {
              const strVal = typeof rawVal === 'string' ? rawVal : String(rawVal ?? '');
              return (
                <div
                  key={def.key}
                  className="vs-overlay-param-row"
                  data-testid={`overlay-param-row-${def.key}`}
                  data-param-changed={changed ? 'true' : 'false'}
                >
                  {renderLabel()}
                  <div className="vs-overlay-param-control">
                    <input
                      id={inputId}
                      type="text"
                      className="vs-input"
                      style={{ height: '26px' }}
                      disabled={disabled}
                      value={strVal}
                      onChange={(e) => void safeOnChangeParam(def.key, e.target.value)}
                    />
                  </div>
                </div>
              );
            }

            if (def.type === 'color') {
              const hexVal = normalizeHexColor(rawVal, normalizeHexColor(def.default, '#f8fafc'));
              return (
                <div
                  key={def.key}
                  className="vs-overlay-param-row"
                  data-testid={`overlay-param-row-${def.key}`}
                  data-param-changed={changed ? 'true' : 'false'}
                >
                  {renderLabel()}
                  <OverlayColorControl
                    inputId={inputId}
                    label={displayLabel}
                    hexVal={hexVal}
                    disabled={disabled}
                    onCommit={(nextHex) => void safeOnChangeParam(def.key, nextHex)}
                  />
                </div>
              );
            }

            if (def.type === 'number' || def.type === 'duration') {
              const min = def.min ?? 0;
              const max = def.max ?? (def.type === 'duration' ? 10 : 100);
              const step = def.step ?? (def.type === 'duration' ? 0.05 : 1);
              const numVal =
                typeof rawVal === 'number' && Number.isFinite(rawVal)
                  ? rawVal
                  : typeof def.default === 'number'
                    ? def.default
                    : min;
              const isNormalizedOpacity =
                def.type === 'number' &&
                min >= 0 &&
                max <= 1 &&
                max > min &&
                /(opacity|alpha)/i.test(`${def.key} ${def.label ?? ''}`);
              const unit = isNormalizedOpacity
                ? '%'
                : (def.unit ?? (def.type === 'duration' ? 's' : ''));

              const commitNum = (candidate: number) => {
                if (!Number.isFinite(candidate)) return;
                const clamped = clampNum(candidate, min, max);
                const decimals = step < 1 ? Math.min(4, String(step).split('.')[1]?.length ?? 2) : 0;
                const rounded = Number(clamped.toFixed(decimals));
                void safeOnChangeParam(def.key, rounded);
              };

              const clampedVal = clampNum(numVal, min, max);
              const displayInputValue = isNormalizedOpacity
                ? String(Math.round(clampedVal * 100))
                : String(numVal);

              return (
                <div
                  key={def.key}
                  className="vs-overlay-param-row"
                  data-testid={`overlay-param-row-${def.key}`}
                  data-param-changed={changed ? 'true' : 'false'}
                >
                  {renderLabel()}
                  <div className="vs-overlay-number-wrap">
                    <input
                      type="range"
                      aria-label={`${displayLabel} slider`}
                      className="vs-overlay-number-slider"
                      disabled={disabled}
                      min={isNormalizedOpacity ? Math.round(min * 100) : min}
                      max={isNormalizedOpacity ? Math.round(max * 100) : max}
                      step={isNormalizedOpacity ? Math.max(1, Math.round(step * 100)) : step}
                      value={isNormalizedOpacity ? Math.round(clampedVal * 100) : clampedVal}
                      onChange={(e) => {
                        const rawNext = Number(e.target.value);
                        commitNum(isNormalizedOpacity ? rawNext / 100 : rawNext);
                      }}
                    />
                    <span className="vs-overlay-number-input-wrap">
                      <input
                        id={inputId}
                        type="text"
                        inputMode="decimal"
                        lang="en-US"
                        className="vs-input vs-overlay-number-input"
                        disabled={disabled}
                        value={displayInputValue}
                        onChange={(e) => {
                          const cleaned = e.target.value.replace('%', '').replace(',', '.').trim();
                          if (!cleaned) return;
                          const parsed = Number(cleaned);
                          if (Number.isFinite(parsed)) {
                            commitNum(isNormalizedOpacity ? parsed / 100 : parsed);
                          }
                        }}
                      />
                      {unit && <span className="vs-overlay-unit">{unit}</span>}
                    </span>
                  </div>
                </div>
              );
            }

            if (def.type === 'enum') {
              const options = def.options ?? [];
              const curVal = typeof rawVal === 'string' ? rawVal : String(def.default ?? options[0]?.value ?? '');
              return (
                <div
                  key={def.key}
                  className="vs-overlay-param-row"
                  data-testid={`overlay-param-row-${def.key}`}
                  data-param-changed={changed ? 'true' : 'false'}
                >
                  {renderLabel()}
                  <div className="vs-overlay-param-control">
                    <select
                      id={inputId}
                      className="vs-select"
                      style={{ height: '26px' }}
                      disabled={disabled}
                      value={curVal}
                      onChange={(e) => void safeOnChangeParam(def.key, e.target.value)}
                    >
                      {options.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
              );
            }

            if (def.type === 'bool') {
              const boolVal = typeof rawVal === 'boolean' ? rawVal : Boolean(def.default);
              return (
                <div
                  key={def.key}
                  className="vs-overlay-param-row"
                  data-testid={`overlay-param-row-${def.key}`}
                  data-param-changed={changed ? 'true' : 'false'}
                >
                  {renderLabel(true)}
                  <div className="vs-overlay-param-control" style={{ justifyContent: 'flex-end' }}>
                    <div
                      className="vs-overlay-bool-seg"
                      role="group"
                      aria-label={displayLabel}
                    >
                      <button
                        type="button"
                        className="vs-overlay-bool-btn"
                        aria-pressed={boolVal}
                        disabled={disabled}
                        onClick={() => {
                          if (!boolVal) void safeOnChangeParam(def.key, true);
                        }}
                      >
                        Yes
                      </button>
                      <button
                        type="button"
                        className="vs-overlay-bool-btn"
                        aria-pressed={!boolVal}
                        disabled={disabled}
                        onClick={() => {
                          if (boolVal) void safeOnChangeParam(def.key, false);
                        }}
                      >
                        No
                      </button>
                    </div>
                  </div>
                </div>
              );
            }

            if (def.type === 'font') {
              const allowedFonts =
                def.allowedFonts && def.allowedFonts.length > 0
                  ? def.allowedFonts
                  : [...ALLOWED_OVERLAY_FONTS];
              const curFont =
                typeof rawVal === 'string' && allowedFonts.includes(rawVal)
                  ? rawVal
                  : typeof def.default === 'string' && allowedFonts.includes(def.default)
                    ? def.default
                    : allowedFonts[0];
              return (
                <div
                  key={def.key}
                  className="vs-overlay-param-row"
                  data-testid={`overlay-param-row-${def.key}`}
                  data-param-changed={changed ? 'true' : 'false'}
                >
                  {renderLabel()}
                  <div className="vs-overlay-param-control">
                    <select
                      id={inputId}
                      className="vs-select"
                      style={{ height: '26px' }}
                      disabled={disabled}
                      value={curFont}
                      onChange={(e) => void safeOnChangeParam(def.key, e.target.value)}
                    >
                      {allowedFonts.map((fontName) => (
                        <option key={fontName} value={fontName}>
                          {fontName}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
              );
            }

            if (def.type === 'position') {
              const parsed = parsePositionValue(rawVal);
              return (
                <div
                  key={def.key}
                  className="vs-overlay-param-row"
                  style={{ alignItems: 'flex-start' }}
                  data-testid={`overlay-param-row-${def.key}`}
                  data-param-changed={changed ? 'true' : 'false'}
                >
                  {renderLabel(false, { paddingTop: '5px' })}
                  <div className="vs-overlay-pos-stack">
                    <select
                      id={inputId}
                      className="vs-select"
                      style={{ height: '26px' }}
                      disabled={disabled}
                      value={parsed.mode}
                      onChange={(e) => {
                        const next = e.target.value;
                        if (next === 'custom') {
                          void safeOnChangeParam(def.key, { x: parsed.x, y: parsed.y });
                        } else {
                          void safeOnChangeParam(def.key, next);
                        }
                      }}
                    >
                      {NAMED_OVERLAY_POSITIONS.map((pos) => (
                        <option key={pos} value={pos}>
                          {POSITION_LABELS[pos]}
                        </option>
                      ))}
                      <option value="custom">Custom offset</option>
                    </select>

                    {parsed.mode === 'custom' && (
                      <div className="vs-overlay-pos-xy">
                        <label className="vs-overlay-pos-axis">
                          <span className="vs-overlay-pos-axis-label">X</span>
                          <input
                            type="number"
                            aria-label={`${def.label} X`}
                            className="vs-input vs-mono"
                            style={{ height: '24px', fontSize: '11px', padding: '0 5px' }}
                            disabled={disabled}
                            min={0.05}
                            max={0.95}
                            step={0.02}
                            value={parsed.x}
                            onChange={(e) =>
                              void safeOnChangeParam(def.key, {
                                x: Number(clampNum(Number(e.target.value), 0.05, 0.95).toFixed(2)),
                                y: parsed.y,
                              })
                            }
                          />
                        </label>
                        <label className="vs-overlay-pos-axis">
                          <span className="vs-overlay-pos-axis-label">Y</span>
                          <input
                            type="number"
                            aria-label={`${def.label} Y`}
                            className="vs-input vs-mono"
                            style={{ height: '24px', fontSize: '11px', padding: '0 5px' }}
                            disabled={disabled}
                            min={0.08}
                            max={0.92}
                            step={0.02}
                            value={parsed.y}
                            onChange={(e) =>
                              void safeOnChangeParam(def.key, {
                                x: parsed.x,
                                y: Number(clampNum(Number(e.target.value), 0.08, 0.92).toFixed(2)),
                              })
                            }
                          />
                        </label>
                      </div>
                    )}
                  </div>
                </div>
              );
            }

            return null;
          })}
        </div>
      ))}
    </div>
  );
};

export default OverlayParamsPanel;
