/// <reference types="vite/client" />
import React from 'react';
import {
  IconDownload,
  IconFileExport,
  IconMovie,
  IconPlayerStop,
  IconStack2,
  IconX,
} from '@tabler/icons-react';
import { API_ROUTES } from '../../shared/api-contract';
import type { ExportJob, FrameRate, StudioTheme } from '../../shared/schema';

import '../blends/blends.css';
import {
  ALL_EXPORT_PRESET_SPECS,
  EXPORT_PRESET_CATALOG,
  PRIMARY_EXPORT_PRESET_SPECS,
  SECONDARY_EXPORT_PRESET_SPECS,
  SHARE_BUDGET_BYTES,
  SHARE_TARGET_BYTES,
  buildBatchExportRequests,
  buildRelativeExportEndpoint,
  evaluateSizeBudget,
  formatBytes,
  formatBytesMb,
  formatClockDuration,
  formatEta,
  formatEtaLeft,
  formatEtaSeconds,
  formatExportErrorSentence,
  formatRelativeExportAge,
  formatTypographicSigned,
  getEncodingStageInfo,
  getExportPresetLabel,
  getExportPresetShortTitle,
  isExportJobActive,
  isExportSelectionActive,
  isOverShareBudget,
  isPresetUnder25MbBudget,
  normalizePresetKey,
  resolveDefaultMasterContainerTags,
  resolveExportPresetMeta,
  validateExportPayload,
  validateMasterContainerTags,
  type EncodingStageInfo,
  type ExportFormInput,
  type ExportPresetSpec,
  type ExportSelectionId,
  type ExportValidationResult,
  type SizeBudgetCheck,
  type StudioConfigMetadataDefaults,
} from './export-helpers';
import './ExportDialog.css';

// Re-export pure helpers so consumers & tests can import directly from ExportDialog
export {
  ALL_EXPORT_PRESET_SPECS,
  EXPORT_PRESET_CATALOG,
  PRIMARY_EXPORT_PRESET_SPECS,
  SECONDARY_EXPORT_PRESET_SPECS,
  SHARE_BUDGET_BYTES,
  SHARE_TARGET_BYTES,
  buildBatchExportRequests,
  buildRelativeExportEndpoint,
  evaluateSizeBudget,
  formatBytes,
  formatBytesMb,
  formatEta,
  formatEtaLeft,
  formatEtaSeconds,
  formatExportErrorSentence,
  formatTypographicSigned,
  getEncodingStageInfo,
  getExportPresetLabel,
  isExportJobActive,
  isExportSelectionActive,
  isOverShareBudget,
  isPresetUnder25MbBudget,
  normalizePresetKey,
  resolveDefaultMasterContainerTags,
  resolveExportPresetMeta,
  validateExportPayload,
  validateMasterContainerTags,
  type EncodingStageInfo,
  type ExportFormInput,
  type ExportPresetSpec,
  type ExportSelectionId,
  type ExportValidationResult,
  type SizeBudgetCheck,
  type StudioConfigMetadataDefaults,
};

import {
  mapDestinationToPreset,
  replaceHyphenMinusInSummary,
  renderPresetIcon,
  getStageDotClass,
  formatProgressMetaLine,
} from './export-dialog-model';
import type { ExportDialogProps } from './export-dialog-model';
export * from './export-dialog-model';

import { useExportDialog } from './useExportDialog';

export const ExportDialog: React.FC<ExportDialogProps> = (props) => {
  const {
  open,
  projectSlug,
  projectDurationSec,
  defaultTheme = 'dark',
  uiTheme,
  jobs,
  activeJobId = null,
  onClose,
  onStartExport,
  onStartBatchExport,
  onCancelExport,
  onDownloadArtifact,
  className,
  projectTitle,
  defaultContainerTags,
  studioConfigDefaults = null,
  onUpdateContainerTags,
  pendingGenerationCount = 0,
  lintIssues = [],
  musicLockMismatch = null,
  heldSlots = [],
  onShowHeldShot,
  onExportRoughCut,
  onShowRoughCutInLibrary,
  destinations,
  onAskRestoreMusicLock,
} = props;
  const {
    monitoredJob,
    displayedLogs,
    effectiveDestinations,
    effectiveMusicLockMismatch,
    musicLockDiffRows,
    selectedHeaderResolution,
    selectedDestination,
    setSelectedDestinationId,
    setSelection,
    selection,
    showMetadataEditor,
    metaTitle,
    setMetaTitle,
    metaCreator,
    setMetaCreator,
    metaYear,
    setMetaYear,
    currentYear,
    metaCopyright,
    setMetaCopyright,
    renderTheme,
    setRenderTheme,
    fps,
    setFps,
    concurrency,
    setConcurrency,
    startSec,
    setStartSec,
    endSec,
    setEndSec,
    includePoster,
    setIncludePoster,
    includeContactSheet,
    setIncludeContactSheet,
    submitting,
    handleStart,
    logViewerRef,
    recentExportJobs,
    setSelectedJobId,
    validationErrors,
    submitError,
    roughCutFeedback,
    heldSlotsBlocked,
    primaryHeldShot,
    heldSlotsReasonText,
    handleShowHeldShot,
    roughCutBusy,
    setRoughCutBusy,
    setRoughCutFeedback,
    standardExportBlocked,
    musicLockBlocked,
    handleExportAllBatch,
    isSelectedPresetRendering,
    selectedExportButtonTitle,
  } = useExportDialog(props);

  if (!open) return null;

  const stageInfo = monitoredJob
    ? getEncodingStageInfo(monitoredJob.status, monitoredJob.phase)
    : null;
  const pct = monitoredJob
    ? Math.max(0, Math.min(100, Math.round(monitoredJob.progressPct)))
    : 0;
  const isJobFailed = monitoredJob?.status === 'failed';

  const hasBudgetViolation = monitoredJob
    ? monitoredJob.outputs.some(
        (out) => evaluateSizeBudget(out.sizeBytes, monitoredJob.preset, out.kind).exceedsBudget,
      )
    : false;

  const detailsLogLines = monitoredJob
    ? [
        monitoredJob.error ? `Error: ${monitoredJob.error}` : null,
        ...displayedLogs,
      ].filter((line): line is string => Boolean(line))
    : [];

  const resolveRecentJobTitle = (job: ExportJob): string => {
    const destName = (job as ExportJob & { destinationName?: string }).destinationName;
    if (destName) {
      return destName === 'Rough Cut Proxy' ? 'Rough cut' : destName;
    }
    const matchedDest = effectiveDestinations.find(
      (d) => d.presetKey === job.preset || d.id === job.preset,
    );
    if (matchedDest) return matchedDest.name;
    return getExportPresetShortTitle(job.preset);
  };

  const manifestOutputs = monitoredJob
    ? monitoredJob.outputs.filter((o) => o.filename.toLowerCase().endsWith('.json'))
    : [];
  const visibleOutputs = monitoredJob
    ? monitoredJob.outputs.filter((o) => !o.filename.toLowerCase().endsWith('.json'))
    : [];

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Export"
      data-testid="export-dialog"
      data-theme={uiTheme ?? defaultTheme}
      className={className ? `vs-export-backdrop ${className}` : 'vs-export-backdrop'}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="vs-export-sheet" data-agent-id="export-sheet">
        {/* Sheet Header */}
        <header className="vs-export-header">
          <div className="vs-export-header-left">
            <h2 className="vs-export-title">
              <IconFileExport size={16} stroke={1.75} />
              Export
            </h2>
            <div className="vs-export-subtitle">
              <span>{projectTitle || projectSlug}</span>
              <span>·</span>
              <span className="vs-export-mono">{formatClockDuration(projectDurationSec)}</span>
            </div>
          </div>

          <button
            type="button"
            className="vs-btn vs-btn-ghost"
            onClick={onClose}
            aria-label="Close export sheet"
          >
            <IconX size={14} stroke={1.75} />
          </button>
        </header>

        {/* Scrollable Right-Sheet Body */}
        <div className="vs-export-body">
          {/* Calm Music Lock Refusal Notice (NO bypass / "Export anyway" button; single "Ask to restore" action) */}
          {effectiveMusicLockMismatch && (
            <div
              className="vs-music-lock-notice"
              data-testid="export-music-lock-notice"
              role="alert"
            >
              <div className="vs-exp-status">
                <span className="vs-exp-dot vs-exp-dot-err" aria-hidden="true" />
                <strong style={{ fontWeight: 600 }}>Music changed</strong>
              </div>
              <p className="vs-export-error-message" style={{ fontSize: '12px' }}>
                The timeline audio differs from Music lock. Restore the locked track before exporting.
              </p>
              <details
                className="vs-export-details"
                data-testid="export-music-lock-diff"
              >
                <summary>Show difference</summary>
                <table className="vs-music-lock-diff-table" data-testid="export-music-lock-diff-table">
                  <thead>
                    <tr>
                      <th>Field</th>
                      <th>Expected</th>
                      <th>Actual</th>
                    </tr>
                  </thead>
                  <tbody>
                    {musicLockDiffRows.map((row) => (
                      <tr key={row.field}>
                        <td>{row.field}</td>
                        <td
                          className={row.field === 'Track' ? undefined : 'vs-export-mono'}
                          data-testid={row.field === 'Track' ? 'export-music-lock-expected' : undefined}
                        >
                          {row.expected}
                        </td>
                        <td
                          className={row.field === 'Track' ? undefined : 'vs-export-mono'}
                          data-testid={row.field === 'Track' ? 'export-music-lock-actual' : undefined}
                        >
                          {row.actual}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </details>
              {onAskRestoreMusicLock && (
                <div className="vs-music-lock-actions">
                  <button
                    type="button"
                    className="vs-btn"
                    data-testid="export-music-lock-ask-restore"
                    onClick={() => onAskRestoreMusicLock(effectiveMusicLockMismatch)}
                  >
                    Ask to restore
                  </button>
                </div>
              )}
            </div>
          )}

          {/* Destinations FIRST (Single source of truth from Settings -> Destinations; no "More presets") */}
          <section className="vs-export-section" data-agent-id="export-destinations">
            <div className="vs-export-section-head">
              <h3 className="vs-export-section-title">Destination</h3>
              <span className="vs-export-meta-text vs-export-mono">
                {selectedHeaderResolution}
              </span>
            </div>

            <div className="vs-preset-list" role="radiogroup" aria-label="Export destination">
              {effectiveDestinations.length > 0
                ? effectiveDestinations.map((dest) => {
                    const presetId = mapDestinationToPreset(dest);
                    const selected = selectedDestination?.id === dest.id;
                    const lufs =
                      typeof dest.lufsTarget === 'number' ? dest.lufsTarget : dest.targetLufs;
                    const framingLabel =
                      dest.blurredFill || dest.framingMode === 'blurred_fill'
                        ? 'Blurred fill'
                        : dest.framingMode === 'contain'
                          ? 'Letterbox'
                          : null;
                    return (
                      <button
                        key={dest.id}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        data-preset-option={presetId}
                        data-destination-option={dest.id}
                        data-agent-id={`destination:${dest.id}`}
                        className={`vs-preset-card${selected ? ' vs-selected' : ''}`}
                        onClick={() => {
                          setSelectedDestinationId(dest.id);
                          setSelection(presetId);
                        }}
                      >
                        <div className="vs-preset-top">
                          <span className="vs-preset-name">
                            {renderPresetIcon(presetId)}
                            {dest.name}
                          </span>
                          <span className="vs-preset-budget vs-export-mono">
                            {formatTypographicSigned(lufs, 1)} LUFS
                          </span>
                        </div>
                        <div className="vs-preset-spec">
                          <span className="vs-export-mono">
                            {dest.width}×{dest.height}
                          </span>{' '}
                          · {dest.aspect} ·{' '}
                          <span className="vs-export-mono">{dest.fps} fps</span>
                          {framingLabel ? ` · ${framingLabel}` : ''}
                          {!dest.template && !dest.isTemplate ? ' · Custom' : ''}
                        </div>
                      </button>
                    );
                  })
                : PRIMARY_EXPORT_PRESET_SPECS.map((spec) => {
                    const selected = selection === spec.id;
                    return (
                      <button
                        key={spec.id}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        data-preset-option={spec.id}
                        data-agent-id={`destination:${spec.id}`}
                        className={`vs-preset-card${selected ? ' vs-selected' : ''}`}
                        onClick={() => setSelection(spec.id)}
                      >
                        <div className="vs-preset-top">
                          <span className="vs-preset-name">
                            {renderPresetIcon(spec.id)}
                            {spec.title}
                          </span>
                          <span className="vs-preset-budget">{spec.budgetLabel}</span>
                        </div>
                        <div className="vs-preset-spec">
                          <span className="vs-export-mono">{spec.resolution}</span> · {spec.captionsSummary}
                        </div>
                      </button>
                    );
                  })}
            </div>
          </section>

          {/* Container Metadata Tags (16:9 Master & Batch All) */}
          {showMetadataEditor && (
            <section className="vs-export-section" data-testid="master-metadata-fields">
              <div className="vs-export-section-head">
                <h3 className="vs-export-section-title">Master metadata</h3>
                <span className="vs-export-meta-text">MP4 tags + .srt</span>
              </div>
              <div className="vs-metadata-box">
                <div className="vs-form-grid">
                  <label className="vs-field">
                    <span className="vs-field-label">Title</span>
                    <input
                      className="vs-export-input"
                      type="text"
                      value={metaTitle}
                      onChange={(e) => setMetaTitle(e.target.value)}
                      placeholder="Film title"
                    />
                  </label>
                  <label className="vs-field">
                    <span className="vs-field-label">Creator</span>
                    <input
                      className="vs-export-input"
                      type="text"
                      value={metaCreator}
                      onChange={(e) => setMetaCreator(e.target.value)}
                      placeholder="Creator name"
                    />
                  </label>
                  <label className="vs-field">
                    <span className="vs-field-label">Year</span>
                    <input
                      className="vs-export-input vs-export-mono"
                      type="text"
                      maxLength={4}
                      value={metaYear}
                      onChange={(e) => setMetaYear(e.target.value)}
                      placeholder={currentYear}
                    />
                  </label>
                  <label className="vs-field">
                    <span className="vs-field-label">Copyright</span>
                    <input
                      className="vs-export-input"
                      type="text"
                      value={metaCopyright}
                      onChange={(e) => setMetaCopyright(e.target.value)}
                      placeholder="Copyright notice"
                    />
                  </label>
                </div>
              </div>
            </section>
          )}

          {/* Options */}
          <section className="vs-export-section" data-agent-id="export-options">
            <h3 className="vs-export-section-title">Options</h3>
            <div className="vs-form-grid-3">
              <label className="vs-field">
                <span className="vs-field-label">Render theme</span>
                <select
                  className="vs-export-input"
                  value={renderTheme}
                  onChange={(e) => setRenderTheme(e.target.value as StudioTheme)}
                >
                  <option value="dark">Dark</option>
                  <option value="light">Light</option>
                </select>
              </label>
              <label className="vs-field">
                <span className="vs-field-label">Frame rate</span>
                <select
                  className="vs-export-input vs-export-mono"
                  value={fps}
                  onChange={(e) => setFps(Number(e.target.value) as FrameRate)}
                >
                  <option value={12}>12 fps</option>
                  <option value={15}>15 fps</option>
                  <option value={24}>24 fps</option>
                  <option value={25}>25 fps</option>
                  <option value={30}>30 fps</option>
                  <option value={60}>60 fps</option>
                </select>
              </label>
              <label className="vs-field">
                <span className="vs-field-label">Parallel renders</span>
                <select
                  className="vs-export-input vs-export-mono"
                  value={concurrency}
                  onChange={(e) => setConcurrency(Number(e.target.value))}
                >
                  <option value={1}>1</option>
                  <option value={2}>2</option>
                  <option value={4}>4</option>
                </select>
              </label>
            </div>

            <div className="vs-form-grid">
              <label className="vs-field">
                <span className="vs-field-label">Start (s)</span>
                <input
                  className="vs-export-input vs-export-mono"
                  type="number"
                  min={0}
                  step={0.1}
                  value={startSec}
                  onChange={(e) => setStartSec(Number(e.target.value))}
                />
              </label>
              <label className="vs-field">
                <span className="vs-field-label">End (s)</span>
                <input
                  className="vs-export-input vs-export-mono"
                  type="number"
                  min={0.1}
                  step={0.1}
                  value={endSec}
                  onChange={(e) => setEndSec(Number(e.target.value))}
                />
              </label>
            </div>

            <div className="vs-checkbox-row">
              <label className="vs-checkbox-label">
                <input
                  type="checkbox"
                  checked={selection === 'all_delivery_batch' ? true : includePoster}
                  disabled={selection === 'all_delivery_batch'}
                  onChange={(e) => setIncludePoster(e.target.checked)}
                />
                Include poster frame (.png)
              </label>
              <label className="vs-checkbox-label">
                <input
                  type="checkbox"
                  checked={includeContactSheet}
                  onChange={(e) => setIncludeContactSheet(e.target.checked)}
                />
                Include contact sheet (.png)
              </label>
            </div>
          </section>

          {/* Active Export Progress (shown live when an export is running or explicitly inspected) */}
          {monitoredJob && stageInfo && (
            <section
              className="vs-export-section"
              aria-label="Export status"
              data-agent-id="export-progress"
            >
              <div className="vs-export-section-head">
                <h3 className="vs-export-section-title">Progress</h3>
              </div>

              <div className="vs-monitor-card" data-testid="export-job-monitor">
                <div className="vs-monitor-head">
                  <span className="vs-monitor-preset">
                    {resolveRecentJobTitle(monitoredJob)}
                  </span>
                  {stageInfo.isActive && onCancelExport && (
                    <button
                      type="button"
                      className="vs-btn vs-btn-ghost vs-btn-danger"
                      onClick={() => void onCancelExport(monitoredJob.jobId)}
                    >
                      <IconPlayerStop size={14} stroke={1.75} />
                      Stop export
                    </button>
                  )}
                </div>

                {isJobFailed ? (
                  <div className="vs-export-error-inline" role="alert">
                    <div className="vs-export-error-row">
                      <p className="vs-export-error-message">
                        {formatExportErrorSentence({
                          error: monitoredJob.error,
                          logs: displayedLogs,
                        })}
                      </p>
                      <button
                        type="button"
                        className="vs-btn"
                        disabled={submitting}
                        onClick={() => void handleStart()}
                      >
                        Try again
                      </button>
                    </div>
                    <details className="vs-export-details">
                      <summary>Details</summary>
                      <pre
                        ref={logViewerRef}
                        className="vs-log-viewer"
                        data-testid="export-log-tail"
                      >
                        {detailsLogLines.length > 0
                          ? detailsLogLines.join('\n')
                          : stageInfo.detail}
                      </pre>
                    </details>
                  </div>
                ) : (
                  <>
                    <div className="vs-progress-row">
                      <div className="vs-progress-meta">
                        <span className="vs-exp-status">
                          <span className={getStageDotClass(stageInfo)} aria-hidden="true" />
                          {stageInfo.label}
                        </span>
                        {monitoredJob.status !== 'completed' && (
                          <span className="vs-progress-mono-meta">
                            {formatProgressMetaLine(monitoredJob, pct)}
                          </span>
                        )}
                      </div>

                      {monitoredJob.status !== 'completed' && monitoredJob.status !== 'cancelled' && (
                        <div
                          className="vs-progress-bar"
                          role="progressbar"
                          aria-valuenow={pct}
                          aria-valuemin={0}
                          aria-valuemax={100}
                          aria-label="Export progress"
                        >
                          <div
                            className="vs-progress-fill"
                            style={{ width: `${pct}%` }}
                          />
                        </div>
                      )}
                    </div>

                    {monitoredJob.status === 'completed' && monitoredJob.audioVerified && (
                      <div
                        className="vs-audio-verified-row"
                        data-testid="export-audio-verified"
                      >
                        <span
                          className={`vs-exp-dot ${
                            monitoredJob.audioVerified.ok ? 'vs-exp-dot-ok' : 'vs-exp-dot-warn'
                          }`}
                          aria-hidden="true"
                        />
                        <span>
                          {monitoredJob.audioVerified.summary
                            ? replaceHyphenMinusInSummary(monitoredJob.audioVerified.summary)
                            : monitoredJob.audioVerified.lufs !== null &&
                                monitoredJob.audioVerified.lufs !== undefined
                              ? `Audio verified · ${formatTypographicSigned(monitoredJob.audioVerified.lufs, 1)} LUFS`
                              : 'Audio verified'}
                        </span>
                      </div>
                    )}

                    <details className="vs-export-details">
                      <summary>Details</summary>
                      {manifestOutputs.length > 0 && (
                        <div className="vs-output-cards" style={{ marginBottom: '6px' }}>
                          {manifestOutputs.map((out) => {
                            const artifactHref =
                              out.url && out.url.startsWith('./api/')
                                ? out.url
                                : API_ROUTES.renderArtifact(monitoredJob.projectSlug, out.filename);
                            return (
                              <div key={out.relPath} className="vs-output-card">
                                <div className="vs-output-info">
                                  <span className="vs-output-name" title={out.relPath}>
                                    {out.filename}
                                  </span>
                                  <div className="vs-output-meta-row">
                                    <span className="vs-export-mono">{formatBytesMb(out.sizeBytes)}</span>
                                  </div>
                                </div>
                                <a
                                  href={artifactHref}
                                  target="_blank"
                                  rel="noreferrer"
                                  className="vs-btn"
                                  onClick={(e) => {
                                    if (onDownloadArtifact) {
                                      e.preventDefault();
                                      onDownloadArtifact(monitoredJob.projectSlug, out.filename);
                                    }
                                  }}
                                >
                                  <IconDownload size={14} stroke={1.75} />
                                  Download
                                </a>
                              </div>
                            );
                          })}
                        </div>
                      )}
                      <pre
                        ref={logViewerRef}
                        className="vs-log-viewer"
                        data-testid="export-log-tail"
                      >
                        {displayedLogs.length > 0
                          ? displayedLogs.join('\n')
                          : `[${stageInfo.label}] ${stageInfo.detail}`}
                      </pre>
                    </details>
                  </>
                )}

                {hasBudgetViolation && (
                  <div className="vs-exp-status" role="alert">
                    <span className="vs-exp-dot vs-exp-dot-err" aria-hidden="true" />
                    One or more share cuts exceed the 25 MB delivery limit.
                  </div>
                )}
              </div>

              {/* Output Files (excluding manifest.json, which lives under Details) */}
              {visibleOutputs.length > 0 && (
                <div className="vs-output-cards" data-testid="export-output-cards">
                  {visibleOutputs.map((out) => {
                    const budget = evaluateSizeBudget(
                      out.sizeBytes,
                      monitoredJob.preset,
                      out.kind,
                    );
                    const artifactHref =
                      out.url && out.url.startsWith('./api/')
                        ? out.url
                        : API_ROUTES.renderArtifact(monitoredJob.projectSlug, out.filename);
                    const budgetDotClass = budget.exceedsBudget
                      ? 'vs-exp-dot vs-exp-dot-err'
                      : budget.nearBudget
                        ? 'vs-exp-dot vs-exp-dot-warn'
                        : 'vs-exp-dot vs-exp-dot-ok';

                    return (
                      <div key={out.relPath} className="vs-output-card">
                        <div className="vs-output-info">
                          <span className="vs-output-name" title={out.relPath}>
                            {out.filename}
                          </span>
                          <div className="vs-output-meta-row">
                            <span className="vs-export-mono">{budget.formattedSize}</span>
                            <span className="vs-exp-status vs-exp-status-muted">
                              <span className={budgetDotClass} aria-hidden="true" />
                              {budget.badgeLabel}
                            </span>
                          </div>
                        </div>

                        <a
                          href={artifactHref}
                          target="_blank"
                          rel="noreferrer"
                          className="vs-btn"
                          onClick={(e) => {
                            if (onDownloadArtifact) {
                              e.preventDefault();
                              onDownloadArtifact(monitoredJob.projectSlug, out.filename);
                            }
                          }}
                        >
                          <IconDownload size={14} stroke={1.75} />
                          Download
                        </a>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          )}

          {/* Collapsed Recent exports list (human labels, no raw job IDs, strictly scoped to this project) */}
          {recentExportJobs.length > 0 && (
            <section className="vs-export-section" data-agent-id="export-recent">
              <details className="vs-export-details" data-testid="export-recent-exports">
                <summary>
                  Recent exports ({recentExportJobs.length})
                </summary>
                <div className="vs-output-cards" style={{ marginTop: '8px' }}>
                  {recentExportJobs.map((job) => {
                    const info = getEncodingStageInfo(job.status, job.phase);
                    const age = formatRelativeExportAge(
                      job.completedAt || job.updatedAt || job.createdAt,
                    );
                    const title = resolveRecentJobTitle(job);
                    const primaryOut = job.outputs.find(
                      (o) => !o.filename.toLowerCase().endsWith('.json'),
                    );
                    const artifactHref = primaryOut
                      ? primaryOut.url && primaryOut.url.startsWith('./api/')
                        ? primaryOut.url
                        : API_ROUTES.renderArtifact(job.projectSlug, primaryOut.filename)
                      : null;
                    return (
                      <div
                        key={job.jobId}
                        className="vs-output-card"
                        data-testid="export-recent-row"
                      >
                        <div className="vs-output-info">
                          <span className="vs-output-name">
                            {title} · {info.label}
                            {age ? ` · ${age}` : ''}
                          </span>
                          {primaryOut && (
                            <div className="vs-output-meta-row">
                              <span className="vs-export-mono">
                                {formatBytesMb(primaryOut.sizeBytes)}
                              </span>
                            </div>
                          )}
                        </div>
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            className="vs-btn vs-btn-ghost"
                            onClick={() => setSelectedJobId(job.jobId)}
                          >
                            Details
                          </button>
                          {primaryOut && artifactHref && (
                            <a
                              href={artifactHref}
                              target="_blank"
                              rel="noreferrer"
                              className="vs-btn"
                              aria-label={`Download ${title}`}
                              onClick={(e) => {
                                if (onDownloadArtifact) {
                                  e.preventDefault();
                                  onDownloadArtifact(job.projectSlug, primaryOut.filename);
                                }
                              }}
                            >
                              <IconDownload size={14} stroke={1.75} />
                            </a>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </details>
            </section>
          )}

          {/* Calm Inline Validation / Submit Error */}
          {(validationErrors.length > 0 || submitError) && (
            <div className="vs-validation-inline" role="alert">
              <p className="vs-export-error-message">
                Couldn’t start this export.
              </p>
              <details className="vs-export-details" open={validationErrors.length > 0}>
                <summary>Details</summary>
                <pre className="vs-log-viewer">
                  {[...validationErrors, ...(submitError ? [submitError] : [])].join('\n')}
                </pre>
              </details>
            </div>
          )}
        </div>

        {/* Inline Rough-Cut Export Feedback (one line + single Show in Library action; no toast) */}
        {roughCutFeedback && (
          <div
            className="vs-export-hold-bar"
            data-testid="export-rough-cut-feedback"
            role={roughCutFeedback.ok ? 'status' : 'alert'}
          >
            <div className="vs-export-hold-text">
              <span
                className={`vs-exp-dot ${roughCutFeedback.ok ? 'vs-exp-dot-ok' : 'vs-exp-dot-err'}`}
                aria-hidden="true"
              />
              <span>{roughCutFeedback.message}</span>
            </div>
            {roughCutFeedback.ok && onShowRoughCutInLibrary && (
              <button
                type="button"
                className="vs-btn vs-export-hold-btn"
                data-testid="export-rough-cut-show-library"
                onClick={() => onShowRoughCutInLibrary(roughCutFeedback.libraryItemId)}
              >
                Show in Library
              </button>
            )}
          </div>
        )}

        {/* Calm Pending Generation Notice sits above the footer next to Hold */}
        {pendingGenerationCount > 0 && (
          <div
            className="vs-export-hold-bar"
            data-testid="export-pending-generations-notice"
            role="status"
          >
            <div className="vs-export-hold-text">
              <span className="vs-exp-dot vs-exp-dot-warn" aria-hidden="true" />
              <span>
                {pendingGenerationCount === 1
                  ? "1 clip is still generating. It'll be left out of this export."
                  : `${pendingGenerationCount} clips are still generating. They'll be left out of this export.`}
              </span>
            </div>
          </div>
        )}

        {/* Calm Held Shot Explanation directly above Export footer */}
        {heldSlotsBlocked && primaryHeldShot && (
          <div
            className="vs-export-hold-bar"
            data-testid="export-held-slots-notice"
            role="status"
            aria-label="Shot on HOLD"
          >
            <div className="vs-export-hold-text">
              <span className="vs-exp-dot vs-exp-dot-warn" aria-hidden="true" />
              <span>{heldSlotsReasonText}</span>
            </div>
            <button
              type="button"
              className="vs-btn vs-export-hold-btn"
              data-testid="export-show-hold-shot"
              onClick={handleShowHeldShot}
            >
              Show {primaryHeldShot.shotId}
            </button>
          </div>
        )}

        {/* Footer (32px controls; sole filled primary button in the sheet) */}
        <footer className="vs-export-footer" data-agent-id="export-footer">
          <div className="vs-export-footer-row">
            {onExportRoughCut && (
              <button
                type="button"
                className="vs-btn"
                data-testid="export-rough-cut-btn"
                disabled={roughCutBusy}
                title="Export a fast proxy rough cut"
                onClick={async () => {
                  setRoughCutBusy(true);
                  setRoughCutFeedback(null);
                  try {
                    const res = (await onExportRoughCut()) as
                      | { ok?: boolean; path?: string; libraryItemId?: string; error?: string }
                      | undefined;
                    if (res && res.ok === false) {
                      setRoughCutFeedback({
                        ok: false,
                        message: res.error || 'Rough-cut export failed.',
                      });
                    } else if (res && res.ok) {
                      setRoughCutFeedback({
                        ok: true,
                        message: 'Rough cut saved',
                        libraryItemId: res.libraryItemId,
                      });
                    }
                  } finally {
                    setRoughCutBusy(false);
                  }
                }}
              >
                <IconMovie size={14} stroke={1.75} />
                {roughCutBusy ? 'Exporting…' : 'Export rough cut'}
              </button>
            )}
            {selection !== 'all_delivery_batch' && (
              <button
                type="button"
                className="vs-btn"
                data-testid="export-all-btn"
                disabled={submitting || standardExportBlocked}
                aria-disabled={submitting || standardExportBlocked}
                title={
                  heldSlotsBlocked
                    ? heldSlotsReasonText
                    : musicLockBlocked
                      ? 'Restore the locked music track before exporting.'
                      : undefined
                }
                onClick={() => void handleExportAllBatch()}
              >
                <IconStack2 size={14} stroke={1.75} />
                Export all
              </button>
            )}
            <button
              type="button"
              className="vs-btn vs-btn-primary"
              data-testid="export-primary-btn"
              disabled={submitting || isSelectedPresetRendering || standardExportBlocked}
              aria-disabled={submitting || isSelectedPresetRendering || standardExportBlocked}
              title={
                heldSlotsBlocked
                  ? heldSlotsReasonText
                  : musicLockBlocked
                    ? 'Restore the locked music track before exporting.'
                    : undefined
              }
              onClick={() => void handleStart()}
            >
              <IconFileExport size={14} stroke={1.75} />
              {submitting
                ? 'Starting…'
                : isSelectedPresetRendering
                  ? 'Exporting…'
                  : selection === 'all_delivery_batch'
                    ? 'Export all (4)'
                    : `Export ${selectedExportButtonTitle}`}
            </button>
          </div>
        </footer>
      </div>
    </div>
  );
};

export default ExportDialog;
