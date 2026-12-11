
import { IconPlus, IconTrash, IconX } from '@tabler/icons-react';
import './SettingsView.css';


import { getManifestAdapterType, validateEngineManifest, splitCsv } from './settings-model';


import { EngineManifestDetail } from './EngineManifestDetail';


import { useSettingsView } from './useSettingsView';


export function renderEnginesSettings(scope: ReturnType<typeof useSettingsView>) {
  const { section, setShowAddEngine, setAddEngineValidation, showAddEngine, engineJsonDraft, setEngineJsonDraft, addEngineValidation, handleValidateEngineDraft, handleSaveNewEngine, engines, selectedEngine, setSelectedEngineId, validatingEngineId, handleValidateSelectedEngine, handleDuplicateRecipe, handleRenameRecipe } = scope;
  return (
    section === 'engines' && (
              <>
                <div className="vs-settings-section-head">
                  <h2 className="vs-settings-section-title">Engines</h2>
                  <button
                    type="button"
                    className="vs-btn"
                    onClick={() => {
                      setShowAddEngine((v) => !v);
                      setAddEngineValidation(null);
                    }}
                  >
                    <IconPlus size={14} stroke={1.75} />
                    Add engine
                  </button>
                </div>

                {showAddEngine && (
                  <div className="vs-settings-card" data-testid="add-engine-panel">
                    <div className="vs-settings-card-head">
                      <h3 className="vs-settings-card-title">Add engine manifest</h3>
                      <button
                        type="button"
                        className="vs-btn vs-btn-ghost vs-btn-icon"
                        aria-label="Close add engine form"
                        onClick={() => setShowAddEngine(false)}
                      >
                        <IconX size={14} stroke={1.75} />
                      </button>
                    </div>

                    <label className="vs-settings-field">
                      <span className="vs-settings-label">Manifest JSON</span>
                      <textarea
                        className="vs-textarea vs-settings-json-textarea"
                        value={engineJsonDraft}
                        onChange={(e) => setEngineJsonDraft(e.target.value)}
                      />
                    </label>

                    {addEngineValidation && (
                      <div
                        className="vs-settings-inline-result"
                        role={addEngineValidation.valid ? 'status' : 'alert'}
                        data-testid="add-engine-validation-result"
                      >
                        <span className="vs-settings-status">
                          <span
                            className={`vs-settings-dot ${addEngineValidation.valid ? 'is-ok' : 'is-err'}`}
                            aria-hidden="true"
                          />
                          <span>{addEngineValidation.valid ? 'Valid' : 'Invalid'}</span>
                        </span>
                        <p>{addEngineValidation.summary}</p>
                        {addEngineValidation.errors.length > 0 && (
                          <details className="vs-settings-details" open>
                            <summary>Details</summary>
                            <ul className="vs-settings-pointer-list">
                              {addEngineValidation.errors.map((issue, idx) => (
                                <li
                                  key={`${issue.pointer}-${idx}`}
                                  className="vs-settings-pointer-item"
                                >
                                  <span className="vs-settings-pointer-path">
                                    {issue.pointer}
                                  </span>
                                  <span className="vs-settings-pointer-msg">
                                    {issue.message}
                                  </span>
                                </li>
                              ))}
                            </ul>
                          </details>
                        )}
                      </div>
                    )}

                    <div className="vs-settings-card-footer">
                      <button
                        type="button"
                        className="vs-btn"
                        onClick={() => void handleValidateEngineDraft()}
                      >
                        Validate
                      </button>
                      <div className="vs-settings-section-actions">
                        <button
                          type="button"
                          className="vs-btn vs-btn-ghost"
                          onClick={() => setShowAddEngine(false)}
                        >
                          Cancel
                        </button>
                        <button
                          type="button"
                          className="vs-btn"
                          onClick={() => void handleSaveNewEngine()}
                        >
                          Save engine
                        </button>
                      </div>
                    </div>
                  </div>
                )}

                {engines.length === 0 ? (
                  <div className="vs-settings-empty">
                    <span>Add an engine manifest to declare generation inputs and parameters.</span>
                    <button
                      type="button"
                      className="vs-btn"
                      onClick={() => setShowAddEngine(true)}
                    >
                      <IconPlus size={14} stroke={1.75} />
                      Add engine
                    </button>
                  </div>
                ) : (
                  <div className="vs-settings-split">
                    <div className="vs-settings-list" role="listbox" aria-label="Engines">
                      {engines.map((entry) => {
                        const isValid =
                          (entry.validation ?? validateEngineManifest(entry.manifest)).valid;
                        return (
                          <button
                            key={entry.manifest.id}
                            type="button"
                            role="option"
                            aria-selected={selectedEngine?.manifest.id === entry.manifest.id}
                            data-engine-id={entry.manifest.id}
                            className={`vs-settings-row${
                              selectedEngine?.manifest.id === entry.manifest.id
                                ? ' is-selected'
                                : ''
                            }`}
                            onClick={() => setSelectedEngineId(entry.manifest.id)}
                          >
                            <span className="vs-settings-row-main">
                              <span className="vs-settings-row-title">
                                {entry.manifest.name || entry.manifest.id}
                              </span>
                              <span className="vs-settings-row-meta vs-settings-mono">
                                {[
                                  getManifestAdapterType(entry.manifest),
                                  entry.manifest.version?.trim(),
                                ]
                                  .filter(Boolean)
                                  .join(' · ')}
                              </span>
                            </span>
                            <span className="vs-settings-status">
                              <span
                                className={`vs-settings-dot ${isValid ? 'is-ok' : 'is-err'}`}
                                aria-hidden="true"
                              />
                              <span>{isValid ? 'Valid' : 'Invalid'}</span>
                            </span>
                          </button>
                        );
                      })}
                    </div>

                    {selectedEngine && (
                      <EngineManifestDetail
                        manifest={selectedEngine.manifest}
                        validation={selectedEngine.validation}
                        validating={validatingEngineId === selectedEngine.manifest.id}
                        onValidate={() => void handleValidateSelectedEngine(selectedEngine)}
                        recipes={selectedEngine.recipes ?? []}
                        onDuplicateRecipe={(recipe) =>
                          void handleDuplicateRecipe(selectedEngine.manifest.id, recipe)
                        }
                        onRenameRecipe={(recipeId, newName) =>
                          void handleRenameRecipe(
                            selectedEngine.manifest.id,
                            recipeId,
                            newName,
                          )
                        }
                      />
                    )}
                  </div>
                )}
              </>
            )
  );
}

export function renderGatesSettings(scope: ReturnType<typeof useSettingsView>) {
  const { section, addGate, config, selectedGate, setSelectedGateId, deleteGate, updateGate } = scope;
  return (
    section === 'gates' && (
              <>
                <div className="vs-settings-section-head">
                  <h2 className="vs-settings-section-title">Gates</h2>
                  <button type="button" className="vs-btn" onClick={addGate}>
                    <IconPlus size={14} stroke={1.75} />
                    Add gate
                  </button>
                </div>

                {config.gates.length === 0 ? (
                  <div className="vs-settings-empty">
                    <span>Add a review gate to check clips before queueing or export.</span>
                    <button type="button" className="vs-btn" onClick={addGate}>
                      <IconPlus size={14} stroke={1.75} />
                      Add gate
                    </button>
                  </div>
                ) : (
                  <div className="vs-settings-split">
                    <div className="vs-settings-list" role="listbox" aria-label="Gates">
                      {config.gates.map((gate) => (
                        <button
                          key={gate.id}
                          type="button"
                          role="option"
                          aria-selected={selectedGate?.id === gate.id}
                          className={`vs-settings-row${
                            selectedGate?.id === gate.id ? ' is-selected' : ''
                          }`}
                          onClick={() => setSelectedGateId(gate.id)}
                        >
                          <span className="vs-settings-row-main">
                            <span className="vs-settings-row-title">{gate.name}</span>
                            <span className="vs-settings-row-meta">{gate.stage}</span>
                          </span>
                          <span className="vs-settings-row-meta">
                            {gate.blocks === 'none'
                              ? 'Advisory'
                              : `Blocks ${gate.blocks}`}
                          </span>
                        </button>
                      ))}
                    </div>

                    {selectedGate && (
                      <div className="vs-settings-card">
                        <div className="vs-settings-card-head">
                          <h3 className="vs-settings-card-title">{selectedGate.name}</h3>
                          <button
                            type="button"
                            className="vs-btn vs-settings-remove-btn"
                            onClick={() => deleteGate(selectedGate.id)}
                          >
                            <IconTrash size={14} stroke={1.75} />
                            Remove
                          </button>
                        </div>

                        <div className="vs-settings-form-grid">
                          <label className="vs-settings-field">
                            <span className="vs-settings-label">Name</span>
                            <input
                              type="text"
                              className="vs-input"
                              value={selectedGate.name}
                              onChange={(e) =>
                                updateGate(selectedGate.id, { name: e.target.value })
                              }
                            />
                          </label>

                          <label className="vs-settings-field">
                            <span className="vs-settings-label">Stage</span>
                            <input
                              type="text"
                              className="vs-input"
                              value={selectedGate.stage}
                              onChange={(e) =>
                                updateGate(selectedGate.id, { stage: e.target.value })
                              }
                              placeholder="pre-export"
                            />
                          </label>

                          <label className="vs-settings-field">
                            <span className="vs-settings-label">Verdict words</span>
                            <input
                              type="text"
                              className="vs-input"
                              value={selectedGate.verdictWords.join(', ')}
                              onChange={(e) =>
                                updateGate(selectedGate.id, {
                                  verdictWords: splitCsv(e.target.value),
                                })
                              }
                              placeholder="pass, revise, block"
                            />
                          </label>

                          <label className="vs-settings-field">
                            <span className="vs-settings-label">Blocks</span>
                            <select
                              className="vs-select"
                              value={selectedGate.blocks}
                              onChange={(e) =>
                                updateGate(selectedGate.id, {
                                  blocks: e.target.value as 'queue' | 'export' | 'none',
                                })
                              }
                            >
                              <option value="queue">Queue</option>
                              <option value="export">Export</option>
                              <option value="none">Nothing</option>
                            </select>
                          </label>
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </>
            )
  );
}
