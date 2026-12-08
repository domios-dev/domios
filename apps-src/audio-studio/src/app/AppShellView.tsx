import type React from 'react';
import { IconCircleCheck, IconDownload, IconLayoutSidebarLeftCollapse, IconLoader2, IconLayoutSidebarRightCollapse, IconLayoutBottombarCollapse, IconPlayerPause, IconPlayerPlay, IconRepeat, IconSettings, IconX } from '@tabler/icons-react';
import { Group, Panel, Separator } from 'react-resizable-panels';
import type { PanelDef, PanelProps } from '../shared/contract';
import { formatRelativeTime } from '../shared/change-display.mjs';
import { AbSegment } from './AbSegment';
import { ExportSheet, RevealPathButton } from './ExportSheet';
import { formatBarRange, trackVocabulary } from './format';
import { ProjectSwitcher } from './ProjectSwitcher';
import { SettingsSheet } from './SettingsSheet';
import { InspectorSection } from './transport/InspectorSection';
import { getListeningRevision } from './transport/transport-state';
import { ARRANGER_MIN_HEIGHT_PX, isAskChangeEntry, type useAppShell } from './App';

function renderPanel(panel: PanelDef, props: PanelProps) {
  const Component = panel.component as React.ComponentType<PanelProps>;
  return <Component key={panel.id} {...props} />;
}

export function AppShellView({
  leftPanels,
  centreTopPanels,
  centreBottomPanels,
  projects,
  activeSlug,
  setActiveSlug,
  projectStateReady,
  doc,
  visiblePanels,
  togglePanel,
  selection,
  loading,
  error,
  setActiveBottomTab,
  rightTab,
  setRightTab,
  changedIds,
  setHoveredChangeIds,
  changes,
  undoingEntryId,
  undoErrorByEntry,
  saveStatus,
  exportCapabilities,
  setPendingTarget,
  transport,
  renderingStems,
  renderError,
  monitorError,
  videoLinks,
  unavailableVideoProjects,
  renderedManifests,
  musicManifests,
  latestMixPath,
  latestMixRevision,
  updatedMixRevision,
  exportSheetOpen,
  setExportSheetOpen,
  agentCue,
  setAgentCue,
  pendingProjectSwitch,
  setPendingProjectSwitch,
  playLoading,
  engine,
  transportRef,
  activeSlugRef,
  requestProjectSwitch,
  refreshProjects,
  handleLoopToggle,
  handlePlayAbSide,
  handleExportSubmit,
  handleListenBeforeAfter,
  handleUndoEntry,
  handleJumpToCue,
  handleOpenVideoProject,
  handleRenderProject,
  panelProps,
  selectedBottomPanel,
  isPlayingProject,
  playheadBarBeat,
  playheadSecText,
  loopOn,
  loopRangeText,
  loopChipText,
  canPlayProject,
  arrangerDefaultHeightPx,
  ensureRenderedStems,
  executeTransportCommand,
  settingsSheetOpen,
  setSettingsSheetOpen,
  studioConfig,
  studioConfigLoading,
  savingProjectsRoot,
  studioConfigError,
  clearStudioConfigError,
  handleDeleteProject,
  handleCommitProjectsRoot,
}: ReturnType<typeof useAppShell>) {
  return (
    <div
      className="relative flex h-full w-full flex-col overflow-hidden"
      data-aus-playing={isPlayingProject ? 'true' : 'false'}
    >
      {/* Single 40px top bar in Video Studio shell order */}
      <header
        data-testid="studio-topbar" data-agent-id="app-header"
        className="aus-titlebar relative z-[101] flex shrink-0 flex-nowrap items-center justify-between gap-2 px-3 text-xs"
      >
        {/* Left: Project switcher */}
        <div className="flex min-w-0 shrink-0 flex-nowrap items-center gap-2">
          <ProjectSwitcher
            projects={projects}
            activeSlug={activeSlug}
            activeTitle={doc?.title}
            onOpen={refreshProjects}
            onSelectProject={(slug) => requestProjectSwitch(slug)}
            onDeleteProject={handleDeleteProject}
          />
          {pendingProjectSwitch && (
            <button
              type="button"
              className="aus-surface aus-muted inline-flex h-7 items-center rounded-md border px-2 text-[11px] whitespace-nowrap"
              disabled={transport.playing && transport.source === 'project'}
              aria-label={`${pendingProjectSwitch.agent ? 'Agent opened' : 'Project selected'} ${projects.find((p) => p.slug === pendingProjectSwitch.project)?.title ?? pendingProjectSwitch.project} · Switch`}
              style={{ borderColor: 'var(--ct-border-subtle, var(--ct-border))' }}
              onClick={() => {
                setActiveSlug(pendingProjectSwitch.project);
                setPendingTarget(pendingProjectSwitch.target ?? null);
                setPendingProjectSwitch(null);
              }}
            >
              {pendingProjectSwitch.agent ? 'Agent opened' : 'Project selected'} {projects.find((p) => p.slug === pendingProjectSwitch.project)?.title ?? pendingProjectSwitch.project} · Switch
            </button>
          )}
        </div>

        {/* Centre: Transport */}
        <div className="flex shrink-0 flex-nowrap items-center gap-1.5" role="group" aria-label="Transport" data-agent-id="transport">
          <button
            type="button"
            className={`aus-btn aus-btn-icon ${isPlayingProject ? 'aus-btn-active' : 'aus-btn-ghost'}`}
            disabled={!canPlayProject || !doc}
            title={!doc ? 'No project' : canPlayProject ? `${isPlayingProject ? 'Pause' : 'Play'} (Space)` : 'Render engine not available'}
            aria-label={playLoading ? 'Loading' : isPlayingProject ? 'Pause' : 'Play'}
            aria-pressed={isPlayingProject}
            aria-busy={playLoading}
            onClick={() => executeTransportCommand({ cmd: 'toggle' })}
          >
            {playLoading ? (
              <span aria-hidden="true">…</span>
            ) : isPlayingProject ? (
              <IconPlayerPause size={13} stroke={1.75} aria-hidden="true" />
            ) : (
              <IconPlayerPlay size={13} stroke={1.75} aria-hidden="true" />
            )}
          </button>

          <button
            type="button"
            className={`aus-btn aus-btn-icon ${loopOn ? 'aus-btn-active' : 'aus-btn-ghost'}`}
            disabled={!canPlayProject || !doc}
            title={!doc ? 'No project' : canPlayProject ? 'Toggle loop playback (L)' : 'Render engine not available'}
            aria-label="Loop"
            aria-pressed={loopOn}
            onClick={handleLoopToggle}
          >
            <IconRepeat size={13} stroke={1.75} aria-hidden="true" />
          </button>

          {/* Time readout: bar:beat + m:ss.mmm */}
          <div
            role="status"
            aria-label="Playhead position"
            aria-valuenow={playheadBarBeat as unknown as number}
            aria-valuetext={playheadBarBeat}
            data-testid="transport-readout"
            className="aus-surface aus-border aus-mono inline-flex h-7 items-center gap-2 rounded-md border px-2 text-xs whitespace-nowrap"
          >
            <span data-testid="readout-bar-beat">{playheadBarBeat}</span>
            <span className="aus-muted" data-testid="readout-timecode">
              {playheadSecText}
            </span>
          </div>
          {updatedMixRevision !== null && (
            <span className="aus-muted text-[10px] whitespace-nowrap" role="status" aria-label={`Updated revision ${updatedMixRevision}`}>
              Updated · rev {updatedMixRevision}
            </span>
          )}

          {loopRangeText && loopChipText && (
            <span
              role="status"
              aria-label="Loop range"
              aria-valuenow={loopChipText as unknown as number}
              aria-valuetext={loopChipText}
              data-testid="transport-loop-readout"
              className="aus-chip-accent inline-flex h-7 items-center rounded-md border px-2 text-[11px] whitespace-nowrap"
            >
              <span data-testid="transport-loop-label">Loop</span>
              <span className="aus-muted whitespace-pre" aria-hidden="true">{' · '}</span>
              <span className="aus-mono" data-testid="transport-loop-value">
                {loopRangeText}
              </span>
            </span>
          )}

          <div className="aus-transport-status">
            {renderError || monitorError ? (
              <div role="alert" className="aus-status aus-transport-error">
                <span className="aus-dot aus-dot-error" aria-hidden="true" />
                <span>{renderError ? "Couldn't render the mix." : "Couldn't prepare playback audio."}</span>
                <button type="button" className="aus-btn aus-btn-quiet" onClick={() => {
                  if (renderError) void handleRenderProject();
                  else { const slug = activeSlugRef.current; if (slug) void ensureRenderedStems(slug, getListeningRevision(transportRef.current)); }
                }}>Retry</button>
                <details className="aus-error-details"><summary>Details</summary><div>{renderError || monitorError}</div></details>
              </div>
            ) : renderingStems ? (
              <span role="status" className="aus-status"><span className="aus-dot aus-dot-rendering" aria-hidden="true" />Preparing monitor audio…</span>
            ) : doc && doc.clips.length > 0 && !canPlayProject ? (
              <span className="aus-muted text-xs whitespace-nowrap">Not rendered yet ·{' '}<button type="button" className="underline" onClick={() => void handleRenderProject()}>Render</button></span>
            ) : null}
          </div>
        </div>

        {/* Right: panel toggles, A/B, save status, Export icon */}
        <div className="flex shrink-0 flex-nowrap items-center gap-2">
          {([
            ['left', 'Library', '1', IconLayoutSidebarLeftCollapse],
            ['right', 'Inspector', '2', IconLayoutSidebarRightCollapse],
            ['bottom', 'Editor', '3', IconLayoutBottombarCollapse],
          ] as const).map(([panel, label, shortcut, Icon]) => (
            <button key={panel} type="button" className={`aus-btn aus-btn-icon ${visiblePanels[panel] ? 'aus-btn-active' : 'aus-btn-ghost'}`}
              aria-label={`${visiblePanels[panel] ? 'Hide' : 'Show'} ${label.toLowerCase()} · Alt+${shortcut}`} aria-pressed={visiblePanels[panel]} title={`${visiblePanels[panel] ? 'Hide' : 'Show'} ${label.toLowerCase()} · Alt+${shortcut}`}
              onClick={() => togglePanel(panel)}><Icon size={15} stroke={1.75} aria-hidden="true" /></button>
          ))}
          <AbSegment
            ab={transport.ab}
            playing={transport.playing}
            source={transport.source}
            currentRevision={doc?.revision ?? transport.revision}
            manifests={musicManifests}
            onPlaySide={handlePlayAbSide}
          />

          {doc && saveStatus.label && !renderError && (
            <div
              className="aus-status aus-save-status"
              role="status"
              aria-label="Save and render status"
              data-testid="save-status"
              data-kind={saveStatus.kind}
              title={typeof saveStatus.revision === 'number' ? `${saveStatus.label} as revision ${saveStatus.revision}` : saveStatus.label}
            >
              {saveStatus.kind === 'rendering'
                ? <IconLoader2 size={13} stroke={1.75} className="aus-spin" aria-hidden="true" />
                : <IconCircleCheck size={13} stroke={1.75} aria-hidden="true" />}
              <span>{saveStatus.label}</span>
            </div>
          )}

          {/* Export is a quiet icon: the sheet it opens carries the formats and the one primary action. */}
          <div className="aus-export-control">
            <button
              type="button"
              className="aus-btn aus-btn-ghost aus-btn-icon"
              aria-label="Export"
              aria-disabled={!doc || doc.clips.length === 0}
              aria-describedby="export-tooltip"
              data-testid="export-btn"
              onClick={() => { if (doc && doc.clips.length > 0) setExportSheetOpen(true); }}
            >
              <IconDownload size={15} stroke={1.75} aria-hidden="true" />
            </button>
            <span id="export-tooltip" role="tooltip" className="aus-export-tooltip">
              {!doc || doc.clips.length === 0 ? 'Nothing to export yet' : 'Export audio, stems or MIDI'}
            </span>
          </div>

          <button
            type="button"
            className={`aus-btn aus-btn-icon ${settingsSheetOpen ? 'aus-btn-active' : 'aus-btn-ghost'}`}
            aria-label="Settings"
            aria-expanded={settingsSheetOpen}
            title="Settings (Ctrl+,)"
            data-testid="settings-btn"
            onClick={() => setSettingsSheetOpen((open) => !open)}
          >
            <IconSettings size={15} stroke={1.75} aria-hidden="true" />
          </button>
        </div>
      </header>



      {/* Dismissible agent cue chip (CONTRACT §14.5) — never auto-plays; uses outline button so Export is sole primary */}
      {agentCue && (
        <div
          role="region"
          aria-label="Agent cue"
          data-testid="agent-cue-chip"
          className="aus-surface aus-border flex shrink-0 items-center justify-between gap-3 border-b px-3 py-1.5 text-xs"
        >
          <div className="flex items-center gap-2">
            <span className="aus-dot aus-dot-rendering" aria-hidden="true" />
            <span>
              Agent cue: {formatBarRange({ tempo: doc?.tempo ?? transport.tempo }, agentCue.startBeat, agentCue.endBeat)}
              {agentCue.loop ? ' (loop)' : ''}
              {agentCue.note ? ` — ${agentCue.note}` : ''}
            </span>
          </div>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              className="aus-btn aus-btn-quiet"
              style={{ height: '24px', padding: '0 8px' }}
              aria-label="Jump to agent cue"
              onClick={handleJumpToCue}
            >
              <span>Jump to cue</span>
            </button>
            <button
              type="button"
              className="aus-btn aus-btn-ghost"
              style={{ height: '24px', padding: '0 8px' }}
              aria-label="Dismiss agent cue"
              onClick={() => setAgentCue(null)}
            >
              <IconX size={12} aria-hidden="true" />
              <span>Dismiss</span>
            </button>
          </div>
        </div>
      )}

      <main className="flex-1 min-h-0 overflow-hidden">
        {(loading || !projectStateReady) && !doc ? (
          <div className="flex h-full items-center justify-center text-sm aus-muted">Loading project…</div>
        ) : error && !doc ? (
          <div className="flex h-full flex-col items-center justify-center gap-1 p-6 text-center">
            <p className="text-sm font-medium">Could not open project</p>
            <p className="aus-muted text-xs">{error}</p>
          </div>
        ) : activeSlug && !panelProps ? (
          <div className="flex h-full items-center justify-center text-sm aus-muted">Loading project…</div>
        ) : !panelProps ? (
          <div className="flex h-full flex-col items-center justify-center gap-1 p-6 text-center">
            <p className="text-sm font-medium">{projects.length === 0 ? 'No projects yet' : 'Select a project to begin'}</p>
            <p className="aus-muted text-xs">
              {projects.length === 0 ? 'Ask an agent: aus project new <name>' : 'Choose a project from the switcher.'}
            </p>
          </div>
        ) : (
          <Group orientation="horizontal" className="h-full w-full">
            {visiblePanels.left && <>
            <Panel defaultSize={240} minSize={180} maxSize={360} className="aus-surface overflow-hidden">
              <aside data-agent-id="library" aria-label="Project library" className="h-full overflow-hidden">
                {leftPanels.map((p) => renderPanel(p, panelProps))}
              </aside>
            </Panel>

            <Separator className="aus-separator aus-separator-h" />
            </>}

            <Panel minSize="40%" className="overflow-hidden">
              <Group key={`centre-split-${panelProps.slug}`} orientation="vertical" className="h-full w-full">
                <Panel
                  defaultSize={arrangerDefaultHeightPx}
                  minSize={ARRANGER_MIN_HEIGHT_PX}
                  maxSize={visiblePanels.bottom ? '75%' : undefined}
                  className="overflow-hidden"
                >
                  <section aria-label="Arrangement area" className="relative h-full overflow-hidden">
                    {centreTopPanels.length > 0 ? (
                      centreTopPanels.map((p) => renderPanel(p, panelProps))
                    ) : (
                      <div className="flex h-full flex-col items-center justify-center gap-1 p-6 text-center">
                        <p className="text-sm font-medium">{panelProps.doc.title}</p>
                        <p className="aus-muted text-xs">
                          Arranger view will appear here when the arrangement domain is loaded.
                        </p>
                      </div>
                    )}
                  </section>
                </Panel>

                {visiblePanels.bottom && <>
                <Separator
                  className="aus-separator aus-separator-v"
                  data-testid="centre-split-divider"
                />

                <Panel minSize={180} className="aus-surface flex flex-col overflow-hidden">
                  <div className="aus-panel-header">
                    <div
                      role="tablist"
                      aria-label="Editor tabs"
                      className="aus-segmented"
                      style={{ height: '24px', padding: '1px' }}
                    >
                      {centreBottomPanels.map((tab) => {
                        const active = selectedBottomPanel?.id === tab.id;
                        return (
                          <button
                            key={tab.id}
                            type="button"
                            role="tab"
                            aria-selected={active}
                            className={`aus-segmented-btn${active ? ' is-selected' : ''}`}
                            style={{ height: '20px', padding: '0 8px', fontSize: '11px' }}
                            onClick={() => setActiveBottomTab(tab.id)}
                          >
                            {tab.title}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                  <div className="flex-1 min-h-0 overflow-hidden">
                    {selectedBottomPanel && renderPanel(selectedBottomPanel, panelProps)}
                  </div>
                </Panel>
                </>}
              </Group>
            </Panel>

            {visiblePanels.right && <>
            <Separator className="aus-separator aus-separator-h" />

            {/* Right Region: Video Studio-style tabbed panel (Inspector | Changes) */}
            <Panel defaultSize={300} minSize={250} maxSize={420} className="aus-panel overflow-hidden">
              <aside
                aria-label="Review and changes"
                data-testid="right-panel"
                className="flex h-full flex-col overflow-hidden"
              >
                <div className="aus-panel-header">
                  <div
                    className="aus-segmented"
                    role="tablist"
                    aria-label="Right panel tabs"
                    data-testid="right-panel-tablist"
                    style={{ height: '24px', padding: '1px' }}
                  >
                    <button
                      type="button"
                      role="tab"
                      aria-selected={rightTab === 'inspector'}
                      data-testid="right-tab-inspector"
                      className={`aus-segmented-btn${rightTab === 'inspector' ? ' is-selected' : ''}`}
                      style={{ height: '20px', padding: '0 8px', fontSize: '11px' }}
                      onClick={() => setRightTab('inspector')}
                    >
                      <span>Inspector</span>
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={rightTab === 'changes'}
                      data-testid="right-tab-changes"
                      className={`aus-segmented-btn${rightTab === 'changes' ? ' is-selected' : ''}`}
                      style={{ height: '20px', padding: '0 8px', fontSize: '11px' }}
                      onClick={() => setRightTab('changes')}
                    >
                      <span>Changes</span>
                    </button>
                  </div>
                </div>

                <div className="flex-1 min-h-0 overflow-hidden">
                  {rightTab === 'inspector' && (
                    <div
                      role="tabpanel"
                      aria-label="Inspector"
                      data-agent-id="inspector"
                      data-testid="right-panel-inspector"
                      className="h-full overflow-y-auto p-3"
                    >
                      <InspectorSection doc={panelProps.doc} api={panelProps.api} />
                      {!selection && videoLinks.map((link) => (
                        <div key={`${link.videoProjectSlug}:${link.revision}`} className="mt-3 border-t pt-2.5 text-xs aus-border">
                          <p>Used in Video Studio: {link.videoProjectTitle}, rev {link.revision}</p>
                          {unavailableVideoProjects.has(link.videoProjectSlug)
                            ? <p role="status" className="aus-muted">Video Studio isn't available here</p>
                            : window.domios?.openApp && <button type="button" className="aus-text-link" onClick={() => void handleOpenVideoProject(link.videoProjectSlug)}>Open in Video Studio</button>}
                        </div>
                      ))}
                      {!selection && (latestMixRevision !== null || renderedManifests[0]) && (
                        <div data-testid="render-mix-line" className="mt-3 border-t pt-2.5 text-xs aus-border">
                          <p>Latest render rev {renderedManifests[0]?.revision ?? latestMixRevision} · mix.wav</p>
                          {latestMixPath && <RevealPathButton filePath={latestMixPath} testId="render-reveal-btn" compact />}
                        </div>
                      )}
                    </div>
                  )}

                  {rightTab === 'changes' && (
                    <section
                      role="tabpanel"
                      aria-label="Changes"
                      data-testid="right-panel-changes" data-agent-id="changes"
                      className="h-full overflow-y-auto p-3 text-xs"
                    >
                      {changes.length === 0 ? (
                        <p className="aus-muted">Agent edits appear here live without moving your view.</p>
                      ) : (
                        <ol className="flex flex-col gap-2">
                          {changes.map((ch) => {
                            const revBefore = Math.max(0, ...changes.filter(entry => entry.revision < ch.revision).map(entry => entry.revision));
                            const abMatchesEntry =
                              transport.ab.enabled &&
                              transport.ab.revA === revBefore &&
                              transport.ab.revB === ch.revision;
                            const isAskEntry = isAskChangeEntry(ch);
                            const isOwnerEntry = ch.actorKind === 'owner';
                            const undoError = undoErrorByEntry[ch.id];
                            return (
                              <li
                                key={ch.id}
                                data-entry-id={ch.id} data-agent-id={`change:${ch.id}`}
                                className="rounded-md border p-2.5 aus-border"
                                style={{ background: 'var(--ct-surface)' }}
                                onMouseEnter={() => setHoveredChangeIds(new Set(ch.changedIds))}
                                onMouseLeave={() => setHoveredChangeIds(new Set())}
                              >
                                <div className="mt-1 flex items-center justify-between gap-2 text-[11px]">
                                  <span className="inline-flex min-w-0 items-center gap-1.5" data-testid="change-meta">
                                    <span
                                      className="aus-dot aus-dot-idle"
                                      data-testid="change-actor-dot"
                                      aria-hidden="true"
                                    />
                                    <span className="truncate" style={{ color: 'var(--ct-fg)' }}>
                                      {ch.actor}
                                    </span>
                                    <span className="aus-muted" aria-hidden="true">
                                      ·
                                    </span>
                                    <span className="aus-muted aus-mono shrink-0">rev {ch.revision}</span>
                                    <span className="aus-muted" aria-hidden="true">·</span>
                                    <span className="font-medium" data-testid="change-summary">{trackVocabulary(ch.summary)}</span>
                                  </span>
                                  {ch.at && <span className="aus-muted aus-mono shrink-0">{formatRelativeTime(ch.at)}</span>}
                                </div>
                                {!isAskEntry && (
                                  <div className="mt-2 flex items-center justify-between gap-2">
                                    <div
                                      className="aus-segmented"
                                      role="group"
                                      aria-label="Listen before and after"
                                      data-testid="change-listen-segment"
                                      style={{ height: '24px', padding: '1px' }}
                                    >
                                      <button
                                        type="button"
                                        className={`aus-segmented-btn${
                                          abMatchesEntry && transport.ab.active === 'A' ? ' is-selected' : ''
                                        }`}
                                        style={{ height: '20px', padding: '0 8px', fontSize: '11px' }}
                                        aria-label={`Listen before ${ch.id}`}
                                        onClick={() => handleListenBeforeAfter(ch, 'A')}
                                      >
                                        Before
                                      </button>
                                      <button
                                        type="button"
                                        className={`aus-segmented-btn${
                                          abMatchesEntry && transport.ab.active === 'B' ? ' is-selected' : ''
                                        }`}
                                        style={{ height: '20px', padding: '0 8px', fontSize: '11px' }}
                                        aria-label={`Listen after ${ch.id}`}
                                        onClick={() => handleListenBeforeAfter(ch, 'B')}
                                      >
                                        After
                                      </button>
                                    </div>
                                    {isOwnerEntry ? (
                                      <button
                                        type="button"
                                        className="aus-text-link"
                                        aria-label={`Undo ${ch.id}`}
                                        data-testid="change-undo-link"
                                        disabled={undoingEntryId === ch.id}
                                        onClick={() => void handleUndoEntry(ch)}
                                      >
                                        Undo
                                      </button>
                                    ) : null}
                                  </div>
                                )}
                                {undoError && (
                                  <p
                                    role="alert"
                                    className="mt-1.5 text-[11px]"
                                    style={{ color: 'var(--ct-err)' }}
                                  >
                                    {undoError}
                                  </p>
                                )}
                              </li>
                            );
                          })}
                        </ol>
                      )}
                    </section>
                  )}
                </div>
              </aside>
            </Panel>
            </>}
          </Group>
        )}
      </main>

      <ExportSheet
        open={exportSheetOpen}
        doc={doc}
        latestRender={renderedManifests[0] ?? null}
        onClose={() => setExportSheetOpen(false)}
        onExport={handleExportSubmit}
        capabilities={exportCapabilities}
      />

      <SettingsSheet
        open={settingsSheetOpen}
        config={studioConfig}
        loading={studioConfigLoading}
        saving={savingProjectsRoot}
        error={studioConfigError}
        onClose={() => setSettingsSheetOpen(false)}
        onCommitProjectsRoot={handleCommitProjectsRoot}
        onClearError={clearStudioConfigError}
      />
    </div>
  );
}
