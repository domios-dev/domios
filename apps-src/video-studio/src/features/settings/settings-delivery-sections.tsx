
import { IconCopy, IconPlus, IconTrash } from '@tabler/icons-react';
import './SettingsView.css';


import { deriveAspectRatioFromDimensions, SAFE_AREA_TEMPLATE_OPTIONS, splitCsv } from './settings-model';
import type { DestinationFraming } from './settings-model';

import { SecretReferenceRow } from './EngineManifestDetail';


import { useSettingsView } from './useSettingsView';


export function renderDestinationsSettings(scope: ReturnType<typeof useSettingsView>) {
  const { section, config, selectedDestination, setSelectedDestinationId, duplicateDestination, deleteDestination, updateDestination } = scope;
  return (
    section === 'destinations' && (
              <>
                <div className="vs-settings-section-head">
                  <h2 className="vs-settings-section-title">Destinations</h2>
                </div>

                <div className="vs-settings-split">
                  <div className="vs-settings-list" role="listbox" aria-label="Destinations">
                    {config.destinations.map((dest) => {
                      const isReadOnly = Boolean(dest.readOnly || dest.isTemplate);
                      return (
                        <button
                          key={dest.id}
                          type="button"
                          role="option"
                          aria-selected={selectedDestination?.id === dest.id}
                          data-destination-id={dest.id}
                          data-agent-id={`destination:${dest.id}`}
                          className={`vs-settings-row${
                            selectedDestination?.id === dest.id ? ' is-selected' : ''
                          }`}
                          onClick={() => setSelectedDestinationId(dest.id)}
                        >
                          <span className="vs-settings-row-main">
                            <span className="vs-settings-row-title">{dest.name}</span>
                            <span className="vs-settings-row-meta vs-settings-mono">
                              {dest.width}×{dest.height} ·{' '}
                              {deriveAspectRatioFromDimensions(dest.width, dest.height)} ·{' '}
                              {dest.fps} fps
                            </span>
                          </span>
                          <span className="vs-settings-row-meta">
                            {isReadOnly ? 'Template' : 'Custom'}
                          </span>
                        </button>
                      );
                    })}
                  </div>

                  {selectedDestination && (() => {
                    const isReadOnly = Boolean(
                      selectedDestination.readOnly || selectedDestination.isTemplate,
                    );
                    return (
                      <div
                        className="vs-settings-card"
                        data-testid={`destination-detail-${selectedDestination.id}`}
                      >
                        <div className="vs-settings-card-head">
                          <div>
                            <h3 className="vs-settings-card-title">
                              {selectedDestination.name}
                            </h3>
                            <span className="vs-settings-row-meta">
                              {isReadOnly
                                ? 'Read-only template · Duplicate to customize'
                                : 'Custom destination'}
                            </span>
                          </div>
                          <div className="vs-settings-section-actions">
                            <button
                              type="button"
                              className="vs-btn"
                              onClick={() => duplicateDestination(selectedDestination)}
                            >
                              <IconCopy size={14} stroke={1.75} />
                              Duplicate
                            </button>
                            {!isReadOnly && (
                              <button
                                type="button"
                                className="vs-btn vs-settings-remove-btn"
                                onClick={() => deleteDestination(selectedDestination.id)}
                              >
                                <IconTrash size={14} stroke={1.75} />
                                Remove
                              </button>
                            )}
                          </div>
                        </div>

                        <div className="vs-settings-form-grid">
                          <label className="vs-settings-field vs-settings-field-full">
                            <span className="vs-settings-label">Name</span>
                            <input
                              type="text"
                              className="vs-input"
                              disabled={isReadOnly}
                              value={selectedDestination.name}
                              onChange={(e) =>
                                updateDestination(selectedDestination.id, {
                                  name: e.target.value,
                                })
                              }
                            />
                          </label>

                          <label className="vs-settings-field">
                            <span className="vs-settings-label">Width</span>
                            <input
                              type="number"
                              className="vs-input vs-mono"
                              disabled={isReadOnly}
                              value={selectedDestination.width}
                              onChange={(e) => {
                                const nextW = Math.max(64, Number(e.target.value) || 1920);
                                updateDestination(selectedDestination.id, {
                                  width: nextW,
                                  aspectRatio: deriveAspectRatioFromDimensions(
                                    nextW,
                                    selectedDestination.height,
                                  ),
                                });
                              }}
                            />
                          </label>

                          <label className="vs-settings-field">
                            <span className="vs-settings-label">Height</span>
                            <input
                              type="number"
                              className="vs-input vs-mono"
                              disabled={isReadOnly}
                              value={selectedDestination.height}
                              onChange={(e) => {
                                const nextH = Math.max(64, Number(e.target.value) || 1080);
                                updateDestination(selectedDestination.id, {
                                  height: nextH,
                                  aspectRatio: deriveAspectRatioFromDimensions(
                                    selectedDestination.width,
                                    nextH,
                                  ),
                                });
                              }}
                            />
                          </label>

                          <div className="vs-settings-field">
                            <span className="vs-settings-label">Aspect</span>
                            <div
                              className="vs-settings-readonly-val vs-settings-mono"
                              data-testid="destination-aspect-readonly"
                            >
                              {deriveAspectRatioFromDimensions(
                                selectedDestination.width,
                                selectedDestination.height,
                              )}
                            </div>
                          </div>

                          <label className="vs-settings-field">
                            <span className="vs-settings-label">Frame rate</span>
                            <select
                              className="vs-select"
                              disabled={isReadOnly}
                              value={selectedDestination.fps}
                              onChange={(e) =>
                                updateDestination(selectedDestination.id, {
                                  fps: Number(e.target.value) as 12 | 15 | 24 | 25 | 30 | 60,
                                })
                              }
                            >
                              <option value={12}>12 fps</option>
                              <option value={15}>15 fps</option>
                              <option value={24}>24 fps</option>
                              <option value={25}>25 fps</option>
                              <option value={30}>30 fps</option>
                              <option value={60}>60 fps</option>
                            </select>
                          </label>

                          <label className="vs-settings-field">
                            <span className="vs-settings-label">Loudness target (LUFS)</span>
                            <input
                              type="number"
                              step={0.5}
                              className="vs-input vs-mono"
                              disabled={isReadOnly}
                              value={selectedDestination.lufsTarget}
                              onChange={(e) =>
                                updateDestination(selectedDestination.id, {
                                  lufsTarget: Number(e.target.value),
                                })
                              }
                            />
                          </label>

                          <label className="vs-settings-field">
                            <span className="vs-settings-label">True-peak limit (dBTP)</span>
                            <input
                              type="number"
                              step={0.1}
                              className="vs-input vs-mono"
                              disabled={isReadOnly}
                              value={selectedDestination.truePeakLimit}
                              onChange={(e) =>
                                updateDestination(selectedDestination.id, {
                                  truePeakLimit: Number(e.target.value),
                                })
                              }
                            />
                          </label>

                          <label className="vs-settings-field">
                            <span className="vs-settings-label">Framing</span>
                            <select
                              className="vs-select"
                              disabled={isReadOnly}
                              value={selectedDestination.framing}
                              onChange={(e) =>
                                updateDestination(selectedDestination.id, {
                                  framing: e.target.value as DestinationFraming,
                                })
                              }
                            >
                              <option value="crop">Crop</option>
                              <option value="blurred-fill">Blurred fill</option>
                              <option value="letterbox">Letterbox</option>
                            </select>
                          </label>

                          <label className="vs-settings-field">
                            <span className="vs-settings-label">Safe-area template</span>
                            <select
                              className="vs-select"
                              data-testid="destination-safe-area-select"
                              disabled={isReadOnly}
                              value={selectedDestination.safeAreaTemplate}
                              onChange={(e) =>
                                updateDestination(selectedDestination.id, {
                                  safeAreaTemplate: e.target.value,
                                })
                              }
                            >
                              {SAFE_AREA_TEMPLATE_OPTIONS.map((opt) => (
                                <option key={opt.value} value={opt.value}>
                                  {opt.label}
                                </option>
                              ))}
                              {!SAFE_AREA_TEMPLATE_OPTIONS.some(
                                (o) => o.value === selectedDestination.safeAreaTemplate,
                              ) && (
                                <option value={selectedDestination.safeAreaTemplate}>
                                  {selectedDestination.safeAreaTemplate}
                                </option>
                              )}
                            </select>
                          </label>
                        </div>

                        <div className="vs-settings-toggle-row">
                          <label className="vs-settings-toggle-label">
                            <input
                              type="checkbox"
                              data-testid="destination-guide-passes-toggle"
                              disabled={isReadOnly}
                              checked={
                                selectedDestination.includeGuidePasses !== undefined
                                  ? selectedDestination.includeGuidePasses
                                  : selectedDestination.guidePasses.length > 0
                              }
                              onChange={(e) =>
                                updateDestination(selectedDestination.id, {
                                  includeGuidePasses: e.target.checked,
                                  guidePasses: e.target.checked
                                    ? selectedDestination.guidePasses.length > 0
                                      ? selectedDestination.guidePasses
                                      : ['guide-passes']
                                    : [],
                                })
                              }
                            />
                            <span>Include guide passes</span>
                          </label>
                        </div>

                        <div className="vs-settings-toggle-row">
                          <label className="vs-settings-toggle-label">
                            <input
                              type="checkbox"
                              data-testid="destination-reveal-toggle"
                              disabled={isReadOnly}
                              checked={
                                selectedDestination.includeReveal !== undefined
                                  ? selectedDestination.includeReveal
                                  : selectedDestination.revealFlags.length > 0
                              }
                              onChange={(e) =>
                                updateDestination(selectedDestination.id, {
                                  includeReveal: e.target.checked,
                                  revealFlags: e.target.checked
                                    ? selectedDestination.revealFlags.length > 0
                                      ? selectedDestination.revealFlags
                                      : ['include-reveal']
                                    : [],
                                })
                              }
                            />
                            <span>Include reveal</span>
                          </label>
                        </div>
                      </div>
                    );
                  })()}
                </div>
              </>
            )
  );
}

export function renderDeliverySettings(scope: ReturnType<typeof useSettingsView>) {
  const { section, addDeliveryTarget, config, selectedDelivery, setSelectedDeliveryId, deleteDeliveryTarget, updateDeliveryTarget } = scope;
  return (
    section === 'delivery' && (
              <>
                <div className="vs-settings-section-head">
                  <h2 className="vs-settings-section-title">Delivery</h2>
                  <button type="button" className="vs-btn" onClick={addDeliveryTarget}>
                    <IconPlus size={14} stroke={1.75} />
                    Add target
                  </button>
                </div>

                {config.delivery.length === 0 ? (
                  <div className="vs-settings-empty">
                    <span>Add a delivery target to verify audio and hand off finished renders.</span>
                    <button type="button" className="vs-btn" onClick={addDeliveryTarget}>
                      <IconPlus size={14} stroke={1.75} />
                      Add target
                    </button>
                  </div>
                ) : (
                  <div className="vs-settings-split">
                    <div className="vs-settings-list" role="listbox" aria-label="Delivery targets">
                      {config.delivery.map((target) => {
                        const isReady = Boolean(
                          target.pluginCapability.trim() && target.ready !== false,
                        );
                        return (
                          <button
                            key={target.id}
                            type="button"
                            role="option"
                            aria-selected={selectedDelivery?.id === target.id}
                            className={`vs-settings-row${
                              selectedDelivery?.id === target.id ? ' is-selected' : ''
                            }`}
                            onClick={() => setSelectedDeliveryId(target.id)}
                          >
                            <span className="vs-settings-row-main">
                              <span className="vs-settings-row-title">{target.name}</span>
                              <span className="vs-settings-row-meta vs-settings-mono">
                                {target.pluginCapability || 'No capability set'}
                              </span>
                            </span>
                            <span className="vs-settings-status">
                              <span
                                className={`vs-settings-dot ${isReady ? 'is-ok' : 'is-warn'}`}
                                aria-hidden="true"
                              />
                              <span>
                                {isReady ? `Ready for ${target.name}` : 'Not ready'}
                              </span>
                            </span>
                          </button>
                        );
                      })}
                    </div>

                    {selectedDelivery && (
                      <div className="vs-settings-card">
                        <div className="vs-settings-card-head">
                          <div>
                            <h3 className="vs-settings-card-title">{selectedDelivery.name}</h3>
                            <span className="vs-settings-status">
                              <span
                                className={`vs-settings-dot ${
                                  selectedDelivery.pluginCapability.trim() &&
                                  selectedDelivery.ready !== false
                                    ? 'is-ok'
                                    : 'is-warn'
                                }`}
                                aria-hidden="true"
                              />
                              <span>
                                {selectedDelivery.pluginCapability.trim() &&
                                selectedDelivery.ready !== false
                                  ? `Ready for ${selectedDelivery.name}`
                                  : 'Not ready'}
                              </span>
                            </span>
                          </div>
                          <button
                            type="button"
                            className="vs-btn vs-settings-remove-btn"
                            onClick={() => deleteDeliveryTarget(selectedDelivery.id)}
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
                              value={selectedDelivery.name}
                              onChange={(e) =>
                                updateDeliveryTarget(selectedDelivery.id, {
                                  name: e.target.value,
                                })
                              }
                            />
                          </label>

                          <label className="vs-settings-field">
                            <span className="vs-settings-label">Plugin capability</span>
                            <input
                              type="text"
                              className="vs-input vs-mono"
                              value={selectedDelivery.pluginCapability}
                              onChange={(e) =>
                                updateDeliveryTarget(selectedDelivery.id, {
                                  pluginCapability: e.target.value,
                                })
                              }
                              placeholder="media.publish"
                            />
                          </label>

                          <label className="vs-settings-field vs-settings-field-full">
                            <span className="vs-settings-label">Secret reference name</span>
                            <input
                              type="text"
                              className="vs-input vs-mono"
                              value={selectedDelivery.secretName ?? ''}
                              onChange={(e) =>
                                updateDeliveryTarget(selectedDelivery.id, {
                                  secretName: e.target.value.trim() || undefined,
                                })
                              }
                              placeholder="DELIVERY_PLUGIN_SECRET"
                            />
                          </label>
                        </div>

                        {selectedDelivery.secretName && (
                          <SecretReferenceRow secretName={selectedDelivery.secretName} />
                        )}

                        <div className="vs-settings-toggle-row">
                          <label className="vs-settings-toggle-label">
                            <input
                              type="checkbox"
                              checked={selectedDelivery.verifyAudio}
                              onChange={(e) =>
                                updateDeliveryTarget(selectedDelivery.id, {
                                  verifyAudio: e.target.checked,
                                })
                              }
                            />
                            <span>Verify audio stream before delivery</span>
                          </label>
                        </div>

                        <div className="vs-settings-toggle-row">
                          <label className="vs-settings-toggle-label">
                            <input
                              type="checkbox"
                              checked={selectedDelivery.verifyLoudness}
                              onChange={(e) =>
                                updateDeliveryTarget(selectedDelivery.id, {
                                  verifyLoudness: e.target.checked,
                                })
                              }
                            />
                            <span>Verify loudness against destination LUFS target</span>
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

export function renderImportSettings(scope: ReturnType<typeof useSettingsView>) {
  const { section, addSequenceAdapter, config, selectedSeqAdapter, setSelectedSeqAdapterId, deleteSequenceAdapter, updateSequenceAdapter, addRunFolderImporter, selectedRunImporter, setSelectedRunImporterId, deleteRunFolderImporter, updateRunFolderImporter } = scope;
  return (
    section === 'import' && (
              <>
                <div className="vs-settings-section-head">
                  <h2 className="vs-settings-section-title">Import</h2>
                </div>

                {/* Source Sequence Adapters */}
                <div className="vs-settings-subsection">
                  <div className="vs-settings-card-head" style={{ borderBottom: 0, paddingBottom: 0 }}>
                    <h3 className="vs-settings-card-title">Source sequence adapters</h3>
                    <button type="button" className="vs-btn" onClick={addSequenceAdapter}>
                      <IconPlus size={14} stroke={1.75} />
                      Add sequence adapter
                    </button>
                  </div>

                  {config.import.sequenceAdapters.length === 0 ? (
                    <div className="vs-settings-empty">
                      <span>No source sequence adapters configured.</span>
                    </div>
                  ) : (
                    <div className="vs-settings-split">
                      <div
                        className="vs-settings-list"
                        role="listbox"
                        aria-label="Source sequence adapters"
                      >
                        {config.import.sequenceAdapters.map((adapter) => (
                          <button
                            key={adapter.id}
                            type="button"
                            role="option"
                            aria-selected={selectedSeqAdapter?.id === adapter.id}
                            className={`vs-settings-row${
                              selectedSeqAdapter?.id === adapter.id ? ' is-selected' : ''
                            }`}
                            onClick={() => setSelectedSeqAdapterId(adapter.id)}
                          >
                            <span className="vs-settings-row-main">
                              <span className="vs-settings-row-title">{adapter.name}</span>
                              <span className="vs-settings-row-meta vs-settings-mono">
                                {adapter.patterns.join(', ')}
                              </span>
                            </span>
                            <span className="vs-settings-row-meta">
                              {adapter.numberingBase}-based
                            </span>
                          </button>
                        ))}
                      </div>

                      {selectedSeqAdapter && (
                        <div className="vs-settings-card">
                          <div className="vs-settings-card-head">
                            <h4 className="vs-settings-card-title">{selectedSeqAdapter.name}</h4>
                            <button
                              type="button"
                              className="vs-btn vs-settings-remove-btn"
                              onClick={() => deleteSequenceAdapter(selectedSeqAdapter.id)}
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
                                value={selectedSeqAdapter.name}
                                onChange={(e) =>
                                  updateSequenceAdapter(selectedSeqAdapter.id, {
                                    name: e.target.value,
                                  })
                                }
                              />
                            </label>

                            <label className="vs-settings-field">
                              <span className="vs-settings-label">Numbering base</span>
                              <select
                                className="vs-select"
                                value={selectedSeqAdapter.numberingBase}
                                onChange={(e) =>
                                  updateSequenceAdapter(selectedSeqAdapter.id, {
                                    numberingBase: Number(e.target.value) === 1 ? 1 : 0,
                                  })
                                }
                              >
                                <option value={0}>0-based</option>
                                <option value={1}>1-based</option>
                              </select>
                            </label>

                            <label className="vs-settings-field">
                              <span className="vs-settings-label">File patterns</span>
                              <input
                                type="text"
                                className="vs-input vs-mono"
                                value={selectedSeqAdapter.patterns.join(', ')}
                                onChange={(e) =>
                                  updateSequenceAdapter(selectedSeqAdapter.id, {
                                    patterns: splitCsv(e.target.value),
                                  })
                                }
                              />
                            </label>

                            <label className="vs-settings-field">
                              <span className="vs-settings-label">Pass names</span>
                              <input
                                type="text"
                                className="vs-input"
                                value={selectedSeqAdapter.passNames.join(', ')}
                                onChange={(e) =>
                                  updateSequenceAdapter(selectedSeqAdapter.id, {
                                    passNames: splitCsv(e.target.value),
                                  })
                                }
                              />
                            </label>

                            <label className="vs-settings-field">
                              <span className="vs-settings-label">Camera file</span>
                              <input
                                type="text"
                                className="vs-input vs-mono"
                                value={selectedSeqAdapter.cameraFile}
                                onChange={(e) =>
                                  updateSequenceAdapter(selectedSeqAdapter.id, {
                                    cameraFile: e.target.value,
                                  })
                                }
                              />
                            </label>

                            <label className="vs-settings-field">
                              <span className="vs-settings-label">Beat-grid file</span>
                              <input
                                type="text"
                                className="vs-input vs-mono"
                                value={selectedSeqAdapter.beatGridFile}
                                onChange={(e) =>
                                  updateSequenceAdapter(selectedSeqAdapter.id, {
                                    beatGridFile: e.target.value,
                                  })
                                }
                              />
                            </label>
                          </div>
                        </div>
                      )}
                    </div>
                  )}
                </div>

                {/* Run-Folder Importers */}
                <div className="vs-settings-subsection">
                  <div className="vs-settings-card-head" style={{ borderBottom: 0, paddingBottom: 0 }}>
                    <h3 className="vs-settings-card-title">Run-folder importers</h3>
                    <button type="button" className="vs-btn" onClick={addRunFolderImporter}>
                      <IconPlus size={14} stroke={1.75} />
                      Add run-folder importer
                    </button>
                  </div>

                  {config.import.runFolderImporters.length === 0 ? (
                    <div className="vs-settings-empty">
                      <span>No run-folder importers configured.</span>
                    </div>
                  ) : (
                    <div className="vs-settings-split">
                      <div
                        className="vs-settings-list"
                        role="listbox"
                        aria-label="Run-folder importers"
                      >
                        {config.import.runFolderImporters.map((importer) => (
                          <button
                            key={importer.id}
                            type="button"
                            role="option"
                            aria-selected={selectedRunImporter?.id === importer.id}
                            className={`vs-settings-row${
                              selectedRunImporter?.id === importer.id ? ' is-selected' : ''
                            }`}
                            onClick={() => setSelectedRunImporterId(importer.id)}
                          >
                            <span className="vs-settings-row-main">
                              <span className="vs-settings-row-title">{importer.name}</span>
                              <span className="vs-settings-row-meta vs-settings-mono">
                                {importer.folderPattern}
                              </span>
                            </span>
                            <span className="vs-settings-row-meta">
                              {importer.manifestFile}
                            </span>
                          </button>
                        ))}
                      </div>

                      {selectedRunImporter && (
                        <div className="vs-settings-card">
                          <div className="vs-settings-card-head">
                            <h4 className="vs-settings-card-title">
                              {selectedRunImporter.name}
                            </h4>
                            <button
                              type="button"
                              className="vs-btn vs-settings-remove-btn"
                              onClick={() => deleteRunFolderImporter(selectedRunImporter.id)}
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
                                value={selectedRunImporter.name}
                                onChange={(e) =>
                                  updateRunFolderImporter(selectedRunImporter.id, {
                                    name: e.target.value,
                                  })
                                }
                              />
                            </label>

                            <label className="vs-settings-field">
                              <span className="vs-settings-label">Folder pattern</span>
                              <input
                                type="text"
                                className="vs-input vs-mono"
                                value={selectedRunImporter.folderPattern}
                                onChange={(e) =>
                                  updateRunFolderImporter(selectedRunImporter.id, {
                                    folderPattern: e.target.value,
                                  })
                                }
                              />
                            </label>

                            <label className="vs-settings-field">
                              <span className="vs-settings-label">Manifest file</span>
                              <input
                                type="text"
                                className="vs-input vs-mono"
                                value={selectedRunImporter.manifestFile}
                                onChange={(e) =>
                                  updateRunFolderImporter(selectedRunImporter.id, {
                                    manifestFile: e.target.value,
                                  })
                                }
                              />
                            </label>

                            <label className="vs-settings-field">
                              <span className="vs-settings-label">Output pattern</span>
                              <input
                                type="text"
                                className="vs-input vs-mono"
                                value={selectedRunImporter.outputPattern}
                                onChange={(e) =>
                                  updateRunFolderImporter(selectedRunImporter.id, {
                                    outputPattern: e.target.value,
                                  })
                                }
                              />
                            </label>
                          </div>

                          <div className="vs-settings-toggle-row">
                            <label className="vs-settings-toggle-label">
                              <input
                                type="checkbox"
                                checked={selectedRunImporter.importReferences}
                                onChange={(e) =>
                                  updateRunFolderImporter(selectedRunImporter.id, {
                                    importReferences: e.target.checked,
                                  })
                                }
                              />
                              <span>Import referenced input files into project library</span>
                            </label>
                          </div>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </>
            )
  );
}
