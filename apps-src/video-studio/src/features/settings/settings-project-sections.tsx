
import {
  IconKey,
  IconPlus,
  IconPlugConnected,
  IconTrash,
} from '@tabler/icons-react';
import './SettingsView.css';
import type { SourceTransportKind } from '../../shared/schema';

import { RENDER_NODE_TRANSPORT_OPTIONS, formatTransportKindLabel } from './settings-model';


import { renderNodeStatusBadge } from './settings-view-helpers';

import { useSettingsView } from './useSettingsView';


export function renderProjectSettings(scope: ReturnType<typeof useSettingsView>) {
  const { section, config, updateProject } = scope;
  return (
    section === 'project' && (
              <>
                <div className="vs-settings-section-head">
                  <h2 className="vs-settings-section-title">Project</h2>
                </div>

                <div
                  className="vs-settings-flat-section"
                  style={{
                    paddingTop: '14px',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '16px',
                  }}
                >
                  <div className="vs-settings-form-grid">
                    <label className="vs-settings-field">
                      <span className="vs-settings-label">Default frame rate</span>
                      <select
                        className="vs-select"
                        value={config.project.defaultFps}
                        onChange={(e) =>
                          updateProject({
                            defaultFps: Number(e.target.value) as 12 | 15 | 24 | 25 | 30 | 60,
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
                      <span className="vs-settings-label">Default destination</span>
                      <select
                        className="vs-select"
                        value={config.project.defaultDestination}
                        onChange={(e) =>
                          updateProject({ defaultDestination: e.target.value })
                        }
                      >
                        {config.destinations.map((dest) => (
                          <option key={dest.id} value={dest.id}>
                            {dest.name}
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>

                  <details
                    className="vs-settings-advanced"
                    data-testid="settings-project-advanced"
                    style={{
                      borderTop: '1px solid var(--vs-border-subtle)',
                      paddingTop: '12px',
                    }}
                  >
                    <summary
                      className="vs-settings-label"
                      style={{ cursor: 'pointer', userSelect: 'none' }}
                    >
                      Advanced
                    </summary>
                    <div
                      className="vs-settings-form-grid"
                      style={{ marginTop: '12px' }}
                    >
                      <label className="vs-settings-field vs-settings-field-full">
                        <span className="vs-settings-label">Project root</span>
                        <input
                          type="text"
                          className="vs-input vs-mono"
                          value={config.project.root}
                          onChange={(e) => updateProject({ root: e.target.value })}
                          placeholder="./projects"
                        />
                      </label>

                      <label className="vs-settings-field vs-settings-field-full">
                        <span className="vs-settings-label">Music lock file name</span>
                        <input
                          type="text"
                          className="vs-input vs-mono"
                          value={config.project.musicLockFile}
                          onChange={(e) =>
                            updateProject({ musicLockFile: e.target.value })
                          }
                          placeholder="music-lock.json"
                        />
                      </label>
                    </div>
                  </details>
                </div>
              </>
            )
  );
}

export function renderLibrariesSettings(scope: ReturnType<typeof useSettingsView>) {
  const { section, addLibrary, config, selectedLibrary, setSelectedLibraryId, deleteLibrary, updateLibrary } = scope;
  return (
    section === 'libraries' && (
              <>
                <div className="vs-settings-section-head">
                  <h2 className="vs-settings-section-title">Libraries</h2>
                  <button type="button" className="vs-btn" onClick={addLibrary}>
                    <IconPlus size={14} stroke={1.75} />
                    Add library
                  </button>
                </div>

                {config.libraries.length === 0 ? (
                  <div className="vs-settings-empty">
                    <span>Add a shared library to browse media across projects.</span>
                    <button type="button" className="vs-btn" onClick={addLibrary}>
                      <IconPlus size={14} stroke={1.75} />
                      Add library
                    </button>
                  </div>
                ) : (
                  <div className="vs-settings-split">
                    <div className="vs-settings-list" role="listbox" aria-label="Libraries">
                      {config.libraries.map((lib) => (
                        <button
                          key={lib.id}
                          type="button"
                          role="option"
                          aria-selected={selectedLibrary?.id === lib.id}
                          className={`vs-settings-row${
                            selectedLibrary?.id === lib.id ? ' is-selected' : ''
                          }`}
                          onClick={() => setSelectedLibraryId(lib.id)}
                        >
                          <span className="vs-settings-row-main">
                            <span className="vs-settings-row-title">{lib.name}</span>
                            <span className="vs-settings-row-meta vs-settings-mono">
                              {lib.root}
                            </span>
                          </span>
                          <span className="vs-settings-row-meta">
                            {lib.mode === 'copy' ? 'Copy' : 'Reference'}
                          </span>
                        </button>
                      ))}
                    </div>

                    {selectedLibrary && (
                      <div className="vs-settings-card">
                        <div className="vs-settings-card-head">
                          <h3 className="vs-settings-card-title">{selectedLibrary.name}</h3>
                          <button
                            type="button"
                            className="vs-btn vs-settings-remove-btn"
                            onClick={() => deleteLibrary(selectedLibrary.id)}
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
                              value={selectedLibrary.name}
                              onChange={(e) =>
                                updateLibrary(selectedLibrary.id, { name: e.target.value })
                              }
                            />
                          </label>

                          <label className="vs-settings-field">
                            <span className="vs-settings-label">Import mode</span>
                            <select
                              className="vs-select"
                              value={selectedLibrary.mode}
                              onChange={(e) =>
                                updateLibrary(selectedLibrary.id, {
                                  mode: e.target.value as 'copy' | 'reference',
                                })
                              }
                            >
                              <option value="copy">Copy</option>
                              <option value="reference">Reference</option>
                            </select>
                          </label>

                          <label className="vs-settings-field vs-settings-field-full">
                            <span className="vs-settings-label">Root directory</span>
                            <input
                              type="text"
                              className="vs-input vs-mono"
                              value={selectedLibrary.root}
                              onChange={(e) =>
                                updateLibrary(selectedLibrary.id, { root: e.target.value })
                              }
                              placeholder="./libraries/shared"
                            />
                          </label>
                        </div>

                        <div className="vs-settings-toggle-row">
                          <label className="vs-settings-toggle-label">
                            <input
                              type="checkbox"
                              checked={selectedLibrary.readOnly}
                              onChange={(e) =>
                                updateLibrary(selectedLibrary.id, {
                                  readOnly: e.target.checked,
                                })
                              }
                            />
                            <span>Read-only (protect source files from edits)</span>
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

export function renderNodesSettings(scope: ReturnType<typeof useSettingsView>) {
  const { section, addRenderNode, config, selectedNode, setSelectedNodeId, testingNodeId, handleTestNodeConnection, deleteRenderNode, updateRenderNode, engines } = scope;
  return (
    section === 'nodes' && (
              <>
                <div className="vs-settings-section-head">
                  <h2 className="vs-settings-section-title">Render nodes</h2>
                  <button type="button" className="vs-btn" onClick={addRenderNode}>
                    <IconPlus size={14} stroke={1.75} />
                    Add node
                  </button>
                </div>

                {config.nodes.length === 0 ? (
                  <div className="vs-settings-empty" data-testid="settings-nodes-empty">
                    <span>Add a render node to run generations.</span>
                    <button type="button" className="vs-btn" onClick={addRenderNode}>
                      <IconPlus size={14} stroke={1.75} />
                      Add node
                    </button>
                  </div>
                ) : (
                  <div className="vs-settings-split">
                    <div className="vs-settings-list" role="listbox" aria-label="Render nodes">
                      {config.nodes.map((node) => (
                        <button
                          key={node.id}
                          type="button"
                          role="option"
                          aria-selected={selectedNode?.id === node.id}
                          data-node-id={node.id}
                          className={`vs-settings-row${
                            selectedNode?.id === node.id ? ' is-selected' : ''
                          }`}
                          onClick={() => setSelectedNodeId(node.id)}
                        >
                          <span className="vs-settings-row-main">
                            <span className="vs-settings-row-title">{node.name}</span>
                            <span
                              className="vs-settings-row-meta"
                              data-testid={`node-transport-summary-${node.id}`}
                            >
                              {[
                                formatTransportKindLabel(node.transportKind),
                                node.gpuLabel || node.address || 'Not configured',
                              ].join(' · ')}
                            </span>
                          </span>
                          {renderNodeStatusBadge(node.status)}
                        </button>
                      ))}
                    </div>

                    {selectedNode && (
                      <div className="vs-settings-card" data-testid={`node-detail-${selectedNode.id}`}>
                        <div className="vs-settings-card-head">
                          <div>
                            <h3 className="vs-settings-card-title">{selectedNode.name}</h3>
                            <div style={{ marginTop: 2 }}>
                              {renderNodeStatusBadge(selectedNode.status)}
                            </div>
                          </div>
                          <div className="vs-settings-section-actions">
                            <button
                              type="button"
                              className="vs-btn"
                              disabled={testingNodeId === selectedNode.id}
                              onClick={() => void handleTestNodeConnection(selectedNode)}
                            >
                              <IconPlugConnected size={14} stroke={1.75} />
                              {testingNodeId === selectedNode.id
                                ? 'Testing...'
                                : 'Test connection'}
                            </button>
                            <button
                              type="button"
                              className="vs-btn vs-settings-remove-btn"
                              onClick={() => deleteRenderNode(selectedNode.id)}
                            >
                              <IconTrash size={14} stroke={1.75} />
                              Remove
                            </button>
                          </div>
                        </div>

                        {selectedNode.lastTestMessage && (
                          <div
                            className="vs-settings-inline-result"
                            role="status"
                            data-testid="node-test-result"
                          >
                            <p>{selectedNode.lastTestMessage}</p>
                            {selectedNode.lastTestDetails && (
                              <details className="vs-settings-details">
                                <summary>Details</summary>
                                <pre className="vs-settings-mono">
                                  {selectedNode.lastTestDetails}
                                </pre>
                              </details>
                            )}
                          </div>
                        )}

                        <div className="vs-settings-form-grid">
                          <label className="vs-settings-field">
                            <span className="vs-settings-label">Name</span>
                            <input
                              type="text"
                              className="vs-input"
                              value={selectedNode.name}
                              onChange={(e) =>
                                updateRenderNode(selectedNode.id, { name: e.target.value })
                              }
                            />
                          </label>

                          <label className="vs-settings-field">
                            <span className="vs-settings-label">Transport</span>
                            <select
                              className="vs-select"
                              data-testid="node-transport-kind-select"
                              value={selectedNode.transportKind ?? 'http'}
                              onChange={(e) =>
                                updateRenderNode(selectedNode.id, {
                                  transportKind: e.target.value as SourceTransportKind,
                                })
                              }
                            >
                              {RENDER_NODE_TRANSPORT_OPTIONS.map((opt) => (
                                <option key={opt.value} value={opt.value}>
                                  {opt.label}
                                </option>
                              ))}
                            </select>
                          </label>

                          <label className="vs-settings-field">
                            <span className="vs-settings-label">Address or mesh peer</span>
                            <input
                              type="text"
                              className="vs-input vs-mono"
                              value={selectedNode.address}
                              onChange={(e) =>
                                updateRenderNode(selectedNode.id, { address: e.target.value })
                              }
                              placeholder={
                                RENDER_NODE_TRANSPORT_OPTIONS.find(
                                  (opt) => opt.value === (selectedNode.transportKind ?? 'http'),
                                )?.placeholder ?? 'https://host:port'
                              }
                            />
                          </label>

                          <label className="vs-settings-field">
                            <span className="vs-settings-label">GPU label</span>
                            <input
                              type="text"
                              className="vs-input"
                              value={selectedNode.gpuLabel}
                              onChange={(e) =>
                                updateRenderNode(selectedNode.id, { gpuLabel: e.target.value })
                              }
                              placeholder="24 GB GPU"
                            />
                          </label>

                          <label className="vs-settings-field">
                            <span className="vs-settings-label">Concurrency</span>
                            <input
                              type="number"
                              min={1}
                              max={32}
                              className="vs-input vs-mono"
                              value={selectedNode.concurrency}
                              onChange={(e) =>
                                updateRenderNode(selectedNode.id, {
                                  concurrency: Math.max(1, Number(e.target.value) || 1),
                                })
                              }
                            />
                          </label>

                          <div className="vs-settings-field vs-settings-field-full">
                            <span className="vs-settings-label">Engines</span>
                            {(() => {
                              const availableEngines: Array<{ id: string; label: string }> = engines.map(
                                (entry) => ({
                                  id: entry.manifest.id,
                                  label: entry.manifest.name || entry.manifest.id,
                                }),
                              );
                              for (const assignedId of selectedNode.engines) {
                                if (!availableEngines.some((e) => e.id === assignedId)) {
                                  availableEngines.push({ id: assignedId, label: assignedId });
                                }
                              }
                              if (availableEngines.length === 0) {
                                return (
                                  <span className="vs-settings-muted">
                                    No engines registered yet. Add an engine in the Engines section.
                                  </span>
                                );
                              }
                              return (
                                <div
                                  className="vs-settings-engine-picker"
                                  role="group"
                                  aria-label="Node engines"
                                  data-testid="node-engines-multiselect"
                                >
                                  {availableEngines.map((eng) => {
                                    const checked = selectedNode.engines.includes(eng.id);
                                    return (
                                      <label
                                        key={eng.id}
                                        className={`vs-settings-engine-option${
                                          checked ? ' is-checked' : ''
                                        }`}
                                      >
                                        <input
                                          type="checkbox"
                                          checked={checked}
                                          onChange={(e) => {
                                            const nextEngines = e.target.checked
                                              ? Array.from(
                                                  new Set([...selectedNode.engines, eng.id]),
                                                )
                                              : selectedNode.engines.filter((id) => id !== eng.id);
                                            updateRenderNode(selectedNode.id, {
                                              engines: nextEngines,
                                            });
                                          }}
                                        />
                                        <span>{eng.label}</span>
                                      </label>
                                    );
                                  })}
                                </div>
                              );
                            })()}
                          </div>

                          <div className="vs-settings-field vs-settings-field-full">
                            <span className="vs-settings-label">Secret reference</span>
                            <div
                              className="vs-settings-secret-combined"
                              data-testid="node-secret-combined-row"
                            >
                              <IconKey size={14} stroke={1.75} className="shrink-0" />
                              <input
                                type="text"
                                aria-label="Secret reference name"
                                className="vs-input vs-mono"
                                style={{ flex: 1, minWidth: 140 }}
                                value={selectedNode.secretName ?? ''}
                                onChange={(e) =>
                                  updateRenderNode(selectedNode.id, {
                                    secretName: e.target.value.trim() || undefined,
                                  })
                                }
                                placeholder="RENDER_NODE_SECRET"
                              />
                              {selectedNode.secretName && (
                                <>
                                  <span
                                    className="vs-settings-secret-inline-status"
                                    data-testid={`secret-ref-${selectedNode.secretName}`}
                                  >
                                    Uses secret{' '}
                                    <span className="vs-settings-mono">
                                      {selectedNode.secretName}
                                    </span>
                                  </span>
                                  <button
                                    type="button"
                                    className="vs-btn shrink-0"
                                    onClick={() => {
                                      window.domios?.action?.('request_secret', {
                                        name: selectedNode.secretName,
                                      });
                                    }}
                                  >
                                    Request secret
                                  </button>
                                </>
                              )}
                            </div>
                          </div>
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </>
            )
  );
}
