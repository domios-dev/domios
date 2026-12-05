import React, { useMemo, useState } from 'react';
import {
  IconCheck,
  IconCopy,
  IconKey,
  IconPencil,
} from '@tabler/icons-react';
import './SettingsView.css';


import {
  parseSecretName,
  getManifestAdapterType,
  getManifestParamsEntries,
  getManifestOutputs,
  humanizeManifestKey,
  validateEngineManifest,
  getDeclaredEngineCapabilities,
  formatEngineParamMeta,
} from './settings-model';
import type { EngineRecipe, EngineManifest, EngineValidationResult } from './settings-model';

export interface SecretReferenceRowProps {
  secretName: string;
}

export const SecretReferenceRow: React.FC<SecretReferenceRowProps> = ({ secretName }) => {
  const [requested, setRequested] = useState(false);

  const handleRequestSecret = () => {
    window.domios?.action?.('request_secret', { name: secretName });
    setRequested(true);
  };

  return (
    <div className="vs-settings-secret-row" data-testid={`secret-ref-${secretName}`}>
      <span className="vs-settings-secret-text">
        <IconKey size={14} stroke={1.75} />
        <span>
          Uses secret <span className="vs-settings-mono">{secretName}</span>
        </span>
      </span>
      <button type="button" className="vs-btn" onClick={handleRequestSecret}>
        {requested ? 'Requested' : 'Request secret'}
      </button>
    </div>
  );
};

export interface EngineManifestDetailProps {
  manifest: EngineManifest;
  validation?: EngineValidationResult;
  validating?: boolean;
  onValidate?: () => void;
  recipes?: readonly EngineRecipe[];
  onDuplicateRecipe?: (recipe: EngineRecipe) => void;
  onRenameRecipe?: (recipeId: string, newName: string) => void;
}

export const EngineManifestDetail: React.FC<EngineManifestDetailProps> = ({
  manifest,
  validation,
  validating = false,
  onValidate,
  recipes = [],
  onDuplicateRecipe,
  onRenameRecipe,
}) => {
  const [renamingRecipeId, setRenamingRecipeId] = useState<string | null>(null);
  const [draftRecipeName, setDraftRecipeName] = useState('');

  const effectiveValidation = validation ?? validateEngineManifest(manifest);
  const declaredCapabilities = useMemo(
    () => getDeclaredEngineCapabilities(manifest),
    [manifest],
  );
  const paramEntries = useMemo(() => getManifestParamsEntries(manifest), [manifest]);
  const structureKinds = manifest.structureKinds ?? [];
  const inputSlots = manifest.inputs ?? [];
  const promptBlocks = manifest.promptBlocks ?? [];
  const outputs = useMemo(() => getManifestOutputs(manifest), [manifest]);
  const secretName = parseSecretName(
    manifest.secretName ?? manifest.transport?.secretName ?? manifest.transport?.authSecretRef,
  );
  const adapterTypeLabel = getManifestAdapterType(manifest);

  return (
    <div className="vs-settings-card" data-testid={`engine-detail-${manifest.id}`}>
      <div className="vs-settings-card-head">
        <div>
          <h3 className="vs-settings-card-title">{manifest.name || manifest.id}</h3>
          {(() => {
            const metaLine = [adapterTypeLabel, manifest.version?.trim()]
              .filter(Boolean)
              .join(' · ');
            return metaLine ? (
              <div className="vs-settings-row-meta vs-settings-mono">{metaLine}</div>
            ) : null;
          })()}
        </div>
        <div className="vs-settings-section-actions">
          <span className="vs-settings-status" data-testid="engine-validity-status">
            <span
              className={`vs-settings-dot ${effectiveValidation.valid ? 'is-ok' : 'is-err'}`}
              aria-hidden="true"
            />
            <span>{effectiveValidation.valid ? 'Valid' : 'Invalid'}</span>
          </span>
          {onValidate && (
            <button
              type="button"
              className="vs-btn"
              disabled={validating}
              onClick={onValidate}
            >
              {validating ? 'Validating...' : 'Validate'}
            </button>
          )}
        </div>
      </div>

      {!effectiveValidation.valid && (
        <div className="vs-settings-inline-result" role="alert" data-testid="engine-validation-error">
          <p>{effectiveValidation.summary}</p>
          {effectiveValidation.errors.length > 0 && (
            <details className="vs-settings-details">
              <summary>Details</summary>
              <ul className="vs-settings-pointer-list">
                {effectiveValidation.errors.map((issue, idx) => (
                  <li key={`${issue.pointer}-${idx}`} className="vs-settings-pointer-item">
                    <span className="vs-settings-pointer-path">{issue.pointer}</span>
                    <span className="vs-settings-pointer-msg">{issue.message}</span>
                  </li>
                ))}
              </ul>
            </details>
          )}
        </div>
      )}

      {secretName && <SecretReferenceRow secretName={secretName} />}

      {/* Declared Structure Kinds */}
      {structureKinds.length > 0 && (
        <div className="vs-settings-subsection" data-testid="engine-structure-kinds">
          <h4 className="vs-settings-subhead">Structure kinds</h4>
          <div className="vs-settings-kv-list">
            {structureKinds.map((kind) => (
              <div key={kind} className="vs-settings-kv-row" data-structure-kind={kind}>
                <span className="vs-settings-kv-key">{humanizeManifestKey(kind)}</span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Declared Inputs / Slots */}
      {inputSlots.length > 0 && (
        <div className="vs-settings-subsection" data-testid="engine-inputs">
          <h4 className="vs-settings-subhead">Inputs</h4>
          <div className="vs-settings-kv-list">
            {inputSlots.map((slot, idx) => {
              const resolvedLabel =
                slot.label?.trim() ||
                slot.name?.trim() ||
                (typeof slot.id === 'string' && slot.id.trim()
                  ? humanizeManifestKey(slot.id)
                  : '');
              const isUnnamed = !resolvedLabel;
              const displayLabel = isUnnamed
                ? inputSlots.length === 1
                  ? 'Unnamed input'
                  : `Input ${idx + 1}`
                : resolvedLabel;
              return (
                <div
                  key={slot.id || `input-${idx}`}
                  className="vs-settings-kv-row"
                  data-slot-kind={slot.kind}
                >
                  <span
                    className={
                      isUnnamed ? 'vs-settings-kv-key vs-settings-muted' : 'vs-settings-kv-key'
                    }
                  >
                    {displayLabel}
                  </span>
                  <span className="vs-settings-kv-val">
                    <span>{slot.kind ? humanizeManifestKey(slot.kind) : 'Unknown'}</span>
                    {slot.required ? ' · Required' : ' · Optional'}
                    {slot.multiple || slot.cardinality === 'multiple' ? ' · Multiple' : ''}
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Declared Prompt Blocks */}
      {promptBlocks.length > 0 && (
        <div className="vs-settings-subsection" data-testid="engine-prompt-blocks">
          <h4 className="vs-settings-subhead">Prompt blocks</h4>
          <div className="vs-settings-kv-list">
            {promptBlocks.map((block) => (
              <div key={block.id} className="vs-settings-kv-row">
                <span className="vs-settings-kv-key">
                  {block.label || humanizeManifestKey(block.id)}
                </span>
                <span className="vs-settings-kv-val">
                  {humanizeManifestKey(block.role || block.id)}
                  {block.required ? ' · Required' : ''}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Declared Parameters */}
      {paramEntries.length > 0 && (
        <div className="vs-settings-subsection" data-testid="engine-params">
          <h4 className="vs-settings-subhead">Parameters</h4>
          <div className="vs-settings-kv-list">
            {paramEntries.map(([key, param]) => (
              <div key={key} className="vs-settings-kv-row" data-param-id={key}>
                <span className="vs-settings-kv-key">
                  {param.label || humanizeManifestKey(key)}
                </span>
                <span className="vs-settings-kv-val vs-settings-mono">
                  {formatEngineParamMeta(param)}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Declared Outputs */}
      {outputs.length > 0 && (
        <div className="vs-settings-subsection" data-testid="engine-outputs">
          <h4 className="vs-settings-subhead">Outputs</h4>
          <div className="vs-settings-kv-list">
            {outputs.map((out, idx) => (
              <div key={out.id ?? `${out.kind}-${idx}`} className="vs-settings-kv-row">
                <span className="vs-settings-kv-key">
                  {out.label || humanizeManifestKey(out.id || out.kind)}
                </span>
                <span className="vs-settings-kv-val">
                  <span>{humanizeManifestKey(out.kind)}</span>
                  {out.format
                    ? ` · ${out.format}`
                    : out.mimeTypes && out.mimeTypes.length > 0
                      ? ` · ${out.mimeTypes.join(', ')}`
                      : ''}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Declared Transport */}
      {manifest.transport && (
        <div className="vs-settings-subsection" data-testid="engine-transport">
          <h4 className="vs-settings-subhead">Transport</h4>
          <div className="vs-settings-kv-list">
            <div className="vs-settings-kv-row">
              <span className="vs-settings-kv-key">Protocol</span>
              <span className="vs-settings-kv-val vs-settings-mono">
                {manifest.transport.type || manifest.transport.kind || 'custom'}
              </span>
            </div>
            {(manifest.transport.endpoint || manifest.transport.submitPath) && (
              <div className="vs-settings-kv-row">
                <span className="vs-settings-kv-key">Endpoint</span>
                <span className="vs-settings-kv-val vs-settings-mono">
                  {manifest.transport.endpoint || manifest.transport.submitPath}
                </span>
              </div>
            )}
            {typeof manifest.transport.timeoutSec === 'number' && (
              <div className="vs-settings-kv-row">
                <span className="vs-settings-kv-key">Timeout</span>
                <span className="vs-settings-kv-val vs-settings-mono">
                  {manifest.transport.timeoutSec} s
                </span>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Declared Capabilities Only (undeclared/false capabilities strictly hidden) */}
      {declaredCapabilities.length > 0 && (
        <div className="vs-settings-subsection" data-testid="engine-capabilities">
          <h4 className="vs-settings-subhead">Capabilities</h4>
          <div className="vs-settings-kv-list">
            {declaredCapabilities.map((cap) => (
              <div
                key={cap.key}
                className="vs-settings-kv-row"
                data-capability={cap.key}
              >
                <span className="vs-settings-kv-key">{cap.label}</span>
                <span className="vs-settings-status">
                  <span className="vs-settings-dot is-ok" aria-hidden="true" />
                  <span>Supported</span>
                </span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Recipes Sub-List per Engine */}
      <div className="vs-settings-subsection" data-testid="engine-recipes">
        <h4 className="vs-settings-subhead">Recipes</h4>
        {recipes.length === 0 ? (
          <div className="vs-settings-muted">No recipes saved for this engine yet.</div>
        ) : (
          <div className="vs-settings-kv-list">
            {recipes.map((recipe) => {
              const isRenaming = renamingRecipeId === recipe.id;
              return (
                <div key={recipe.id} className="vs-settings-recipe-row">
                  {isRenaming ? (
                    <form
                      style={{ display: 'flex', alignItems: 'center', gap: 6, flex: 1 }}
                      onSubmit={(e) => {
                        e.preventDefault();
                        const trimmed = draftRecipeName.trim();
                        if (trimmed && onRenameRecipe) {
                          onRenameRecipe(recipe.id, trimmed);
                        }
                        setRenamingRecipeId(null);
                      }}
                    >
                      <input
                        type="text"
                        aria-label={`Rename recipe ${recipe.name}`}
                        className="vs-input"
                        value={draftRecipeName}
                        onChange={(e) => setDraftRecipeName(e.target.value)}
                      />
                      <button type="submit" className="vs-btn">
                        <IconCheck size={14} stroke={1.75} />
                        Save
                      </button>
                      <button
                        type="button"
                        className="vs-btn vs-btn-ghost"
                        onClick={() => setRenamingRecipeId(null)}
                      >
                        Cancel
                      </button>
                    </form>
                  ) : (
                    <>
                      <span className="vs-settings-kv-key">{recipe.name}</span>
                      <div className="vs-settings-recipe-actions">
                        {onRenameRecipe && (
                          <button
                            type="button"
                            className="vs-btn vs-btn-ghost"
                            onClick={() => {
                              setRenamingRecipeId(recipe.id);
                              setDraftRecipeName(recipe.name);
                            }}
                          >
                            <IconPencil size={13} stroke={1.75} />
                            Rename
                          </button>
                        )}
                        {onDuplicateRecipe && (
                          <button
                            type="button"
                            className="vs-btn vs-btn-ghost"
                            onClick={() => onDuplicateRecipe(recipe)}
                          >
                            <IconCopy size={13} stroke={1.75} />
                            Duplicate
                          </button>
                        )}
                      </div>
                    </>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
};

// ============================================================================
// Navigation Definition (All 8 Sections)
// ============================================================================
