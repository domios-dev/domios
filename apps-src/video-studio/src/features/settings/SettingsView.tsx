import React from 'react';
import { IconX } from '@tabler/icons-react';
import './SettingsView.css';


import type { SettingsViewProps } from './settings-model';
export * from './settings-model';

import { EngineManifestDetail, SecretReferenceRow } from './EngineManifestDetail';
export { EngineManifestDetail, SecretReferenceRow } from './EngineManifestDetail';
export type { EngineManifestDetailProps, SecretReferenceRowProps } from './EngineManifestDetail';

import { SETTINGS_NAV_ITEMS } from './settings-view-helpers';

import { useSettingsView } from './useSettingsView';

import { renderProjectSettings, renderLibrariesSettings, renderNodesSettings } from './settings-project-sections';
import { renderEnginesSettings, renderGatesSettings } from './settings-engine-sections';
import { renderDestinationsSettings, renderDeliverySettings, renderImportSettings } from './settings-delivery-sections';

export const SettingsView: React.FC<SettingsViewProps> = (props) => {
  const scope = useSettingsView(props);
  const {
    className,
    loading,
    saveStatus,
    onClose,
    section,
    setSection,
    setShowAddEngine,
    saveError,
    config,
    updateProject,
    addLibrary,
    selectedLibrary,
    setSelectedLibraryId,
    deleteLibrary,
    updateLibrary,
    addRenderNode,
    selectedNode,
    setSelectedNodeId,
    testingNodeId,
    handleTestNodeConnection,
    deleteRenderNode,
    updateRenderNode,
    engines,
    setAddEngineValidation,
    showAddEngine,
    engineJsonDraft,
    setEngineJsonDraft,
    addEngineValidation,
    handleValidateEngineDraft,
    handleSaveNewEngine,
    selectedEngine,
    setSelectedEngineId,
    validatingEngineId,
    handleValidateSelectedEngine,
    handleDuplicateRecipe,
    handleRenameRecipe,
    addGate,
    selectedGate,
    setSelectedGateId,
    deleteGate,
    updateGate,
    selectedDestination,
    setSelectedDestinationId,
    duplicateDestination,
    deleteDestination,
    updateDestination,
    addDeliveryTarget,
    selectedDelivery,
    setSelectedDeliveryId,
    deleteDeliveryTarget,
    updateDeliveryTarget,
    addSequenceAdapter,
    selectedSeqAdapter,
    setSelectedSeqAdapterId,
    deleteSequenceAdapter,
    updateSequenceAdapter,
    addRunFolderImporter,
    selectedRunImporter,
    setSelectedRunImporterId,
    deleteRunFolderImporter,
    updateRunFolderImporter,
  } = scope;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Settings"
      data-testid="settings-view"
      data-agent-id="settings"
      className={className ? `vs-settings-root ${className}` : 'vs-settings-root'}
    >
      {loading && <div className="vs-loading-hairline" aria-hidden="true" />}

      {/* Top Header */}
      <header className="vs-settings-topbar">
        <div className="vs-settings-topbar-left">
          <h1 className="vs-settings-title">Settings</h1>
          {saveStatus === 'saving' && (
            <span className="vs-settings-status vs-settings-status-muted">
              <span className="vs-settings-dot is-accent" aria-hidden="true" />
              <span>Saving</span>
            </span>
          )}
          {saveStatus === 'saved' && (
            <span className="vs-settings-status vs-settings-status-muted">
              <span className="vs-settings-dot is-ok" aria-hidden="true" />
              <span>Saved</span>
            </span>
          )}
          {saveStatus === 'error' && (
            <span className="vs-settings-status" role="alert">
              <span className="vs-settings-dot is-err" aria-hidden="true" />
              <span>Could not save settings.</span>
            </span>
          )}
        </div>

        <div className="vs-settings-topbar-right">
          <button
            type="button"
            className="vs-btn vs-btn-ghost"
            aria-label="Close settings"
            data-testid="settings-close-btn"
            onClick={onClose}
          >
            <IconX size={14} stroke={1.75} />
            <span>Close</span>
          </button>
        </div>
      </header>

      {/* Main 200px Left Nav + Right Content */}
      <div className="vs-settings-shell">
        <nav
          className="vs-settings-nav"
          aria-label="Settings sections"
          data-agent-id="settings-nav"
        >
          {SETTINGS_NAV_ITEMS.map((item) => {
            const active = section === item.id;
            return (
              <button
                key={item.id}
                type="button"
                aria-current={active ? 'page' : undefined}
                data-settings-section={item.id}
                className={`vs-settings-nav-item${active ? ' is-active' : ''}`}
                onClick={() => {
                  setSection(item.id);
                  setShowAddEngine(false);
                }}
              >
                {item.icon}
                <span>{item.label}</span>
              </button>
            );
          })}
        </nav>

        <main className="vs-settings-main" data-agent-id={`settings-section:${section}`}>
          <div className="vs-settings-content">
            {saveError && (
              <div className="vs-settings-inline-result" role="alert">
                <p>Changes could not be written to studio configuration.</p>
                <details className="vs-settings-details">
                  <summary>Details</summary>
                  <pre className="vs-settings-mono">{saveError}</pre>
                </details>
              </div>
            )}

            {/* ============================================================
             * 1. Project
             * ============================================================ */}
            {renderProjectSettings(scope)}

            {/* ============================================================
             * 2. Libraries
             * ============================================================ */}
            {renderLibrariesSettings(scope)}

            {/* ============================================================
             * 3. Render nodes
             * ============================================================ */}
            {renderNodesSettings(scope)}

            {/* ============================================================
             * 4. Engines
             * ============================================================ */}
            {renderEnginesSettings(scope)}

            {/* ============================================================
             * 5. Gates
             * ============================================================ */}
            {renderGatesSettings(scope)}

            {/* ============================================================
             * 6. Destinations (Templates read-only with Duplicate)
             * ============================================================ */}
            {renderDestinationsSettings(scope)}

            {/* ============================================================
             * 7. Delivery
             * ============================================================ */}
            {renderDeliverySettings(scope)}

            {/* ============================================================
             * 8. Import (Source Sequence Adapters & Run-Folder Importers)
             * ============================================================ */}
            {renderImportSettings(scope)}
          </div>
        </main>
      </div>
    </div>
  );
};

export default SettingsView;
