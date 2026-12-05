import React from 'react';
import {
  IconCheck,
  IconCopy,
  IconExternalLink,
  IconLayoutColumns,
  IconMessagePlus,
  IconX,
} from '@tabler/icons-react';
import { formatLinkedAppName } from '../bridge/domios-bridge';
import { CompositingInspectorSection } from '../features/compositing/CompositingInspectorSection';
import { clipHasCompositing } from '../features/compositing/CompositingPreviewCanvas';
import { OverlayParamsPanel } from '../features/overlays/OverlayParamsPanel';
import { SlotInspectorSection } from '../features/slots/SlotInspectorSection';
import { formatRecipeShortName, resolveActiveRecipe, resolveEngineLabel } from '../features/generation/generation-adapter';
import { RefPreviewPopover } from '../features/generation/RefPreviewPopover';
import '../features/generation/generation.css';
import { formatLibraryDuration } from '../features/library/LibraryView';

import { type Generation, type TimelineClip } from '../shared/schema';

import { AdapterReferencesSection, AdapterGenerationSection, ShotCardInspectorSection } from './InspectorGenerationSections';

export { AdapterReferencesSection, AdapterGenerationSection, ShotCardInspectorSection } from './InspectorGenerationSections';
export type { AdapterReferencesSectionProps, AdapterGenerationSectionProps, ShotCardInspectorSectionProps } from './InspectorGenerationSections';

export interface InspectorPanelProps {
  onClose?: () => void;
}

import {
  formatFileSize,
  formatDisplayLibraryPath,
  formatDateTime,
  formatPresetName,
  inferRenderPresetFromFilename,
  DisclosureSection,
  formatCurveLabel,
  formatAlignLabel,
} from './inspector-format';


import { useInspectorPanel } from './useInspectorPanel';

import { renderInspectorChanges } from './inspector-changes';

export const InspectorPanel: React.FC<InspectorPanelProps> = (props) => {
  const scope = useInspectorPanel(props);
  const {
    tab,
    setTab,
    onClose,
    effectInspectorData,
    setPlayheadSec,
    setSelectedClipId,
    setViewportMode,
    setCommentDraft,
    blendInspectorData,
    inspectedContext,
    selectedLibraryItem,
    statusDisplay,
    setTakesCompareClipId,
    askAboutClip,
    activeProject,
    matchedAdapter,
    askToGenerate,
    askToUseTake,
    openLinkedAudioClip,
    playheadSec,
    sourceTransportLine,
    askAboutTransition,
    studioConfig,
    copiedPath,
    handleCopyPath,
    frameIndexing,
    lintIssues,
    setPreviewRefItem,
    askToRestoreOriginalRef,
    openRegenerateComment,
    shotDisplay,
    handleJumpToUsage,
    activeCaptionTrack,
    changeLog,
    followChanges,
    setFollowChanges,
    handleJumpToChangeClip,
    undoOwnerOp,
    askToRevertAgentOp,
    previewRefItem,
  } = scope;

  return (
    <aside
      aria-label="Inspector"
      data-agent-id="inspector"
      className="vs-panel flex h-full flex-col overflow-hidden"
    >
      {/* 32px Panel Header: Inspector | Captions | Changes */}
      <div className="vs-panel-header" style={{ padding: '0 8px' }}>
        <div
          className="vs-segmented flex-1"
          role="tablist"
          aria-label="Inspector sections"
          data-agent-id="inspector-tabs"
          style={{ height: '24px', padding: '1px' }}
        >
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'clip' || tab === 'comments'}
            data-testid="inspector-tab-clip"
            className={`vs-segmented-btn flex-1 ${tab === 'clip' || tab === 'comments' ? 'is-selected' : ''}`}
            style={{ height: '20px', padding: '0 5px', fontSize: '11px' }}
            onClick={() => setTab('clip')}
          >
            <span>Inspector</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'captions'}
            data-testid="inspector-tab-captions"
            className={`vs-segmented-btn flex-1 ${tab === 'captions' ? 'is-selected' : ''}`}
            style={{ height: '20px', padding: '0 5px', fontSize: '11px' }}
            onClick={() => setTab('captions')}
          >
            <span>Captions</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'changes'}
            data-testid="inspector-tab-changes"
            className={`vs-segmented-btn flex-1 ${tab === 'changes' ? 'is-selected' : ''}`}
            style={{ height: '20px', padding: '0 5px', fontSize: '11px' }}
            onClick={() => setTab('changes')}
          >
            <span>Changes</span>
          </button>
        </div>

        {onClose && (
          <button
            type="button"
            className="vs-btn vs-btn-ghost vs-btn-icon"
            style={{ height: '24px', width: '24px', minWidth: '24px' }}
            aria-label="Close inspector"
            title="Close inspector"
            onClick={onClose}
          >
            <IconX size={14} stroke={1.75} />
          </button>
        )}
      </div>

      {/* Tab Body */}
      <div data-agent-id="inspector-body" className="flex-1 overflow-y-auto p-3">
        {/* Read-Only Inspector Tab */}
        {(tab === 'clip' || tab === 'comments') && (
          <>
            {effectInspectorData ? (
              <div
                data-testid="inspector-effect-region-section"
                data-agent-id={`effect:${effectInspectorData.region.id}`}
                data-inspect-mode="effect"
                className="flex flex-col gap-3 text-[12px]"
              >
                <div
                  className="flex flex-col gap-1 pb-3"
                  style={{ borderBottom: '1px solid var(--vs-border-subtle)' }}
                >
                  <span className="vs-muted text-[11px]">Between-tracks effect</span>
                  <div
                    className="truncate text-[13px] font-semibold"
                    title={effectInspectorData.region.label}
                  >
                    {effectInspectorData.region.label}
                  </div>
                </div>

                <DisclosureSection title="Details" defaultOpen>
                  <div className="vs-ro-kv-list">
                    <div className="vs-ro-kv-row">
                      <span className="vs-ro-kv-key">Kind</span>
                      <span className="vs-ro-kv-val">{effectInspectorData.kindLabel}</span>
                    </div>
                    <div className="vs-ro-kv-row">
                      <span className="vs-ro-kv-key">Range</span>
                      <span className="vs-ro-kv-val vs-mono">
                        {formatLibraryDuration(effectInspectorData.region.startSec)}–
                        {formatLibraryDuration(effectInspectorData.region.endSec)}
                      </span>
                    </div>
                    <div className="vs-ro-kv-row">
                      <span className="vs-ro-kv-key">Duration</span>
                      <span className="vs-ro-kv-val vs-mono">
                        {effectInspectorData.durationSec.toFixed(1)}s
                      </span>
                    </div>
                    <div className="vs-ro-kv-row">
                      <span className="vs-ro-kv-key">Upper clip</span>
                      {effectInspectorData.upperClip ? (
                        <button
                          type="button"
                          className="vs-btn vs-btn-ghost text-[12px]"
                          style={{ height: '20px', padding: 0, justifyContent: 'flex-end', border: 'none' }}
                          onClick={() => {
                            setPlayheadSec(effectInspectorData.upperClip!.startSec);
                            setSelectedClipId(effectInspectorData.upperClip!.id);
                          }}
                        >
                          {effectInspectorData.upperClip.name}
                        </button>
                      ) : (
                        <span className="vs-ro-kv-val vs-mono">
                          {effectInspectorData.region.upperClipId}
                        </span>
                      )}
                    </div>
                    <div className="vs-ro-kv-row">
                      <span className="vs-ro-kv-key">Lower clip</span>
                      {effectInspectorData.lowerClip ? (
                        <button
                          type="button"
                          className="vs-btn vs-btn-ghost text-[12px]"
                          style={{ height: '20px', padding: 0, justifyContent: 'flex-end', border: 'none' }}
                          onClick={() => {
                            setPlayheadSec(effectInspectorData.lowerClip!.startSec);
                            setSelectedClipId(effectInspectorData.lowerClip!.id);
                          }}
                        >
                          {effectInspectorData.lowerClip.name}
                        </button>
                      ) : (
                        <span className="vs-ro-kv-val vs-mono">
                          {effectInspectorData.region.lowerClipId}
                        </span>
                      )}
                    </div>
                  </div>
                </DisclosureSection>

                {effectInspectorData.region.declaredParams &&
                effectInspectorData.region.declaredParams.length > 0 ? (
                  <DisclosureSection title="Parameters" defaultOpen>
                    <OverlayParamsPanel
                      targetId={effectInspectorData.region.id}
                      params={effectInspectorData.region.declaredParams}
                      values={effectInspectorData.region.params ?? {}}
                      readOnly
                      onAskToChange={() => {
                        setViewportMode('preview');
                        setPlayheadSec(effectInspectorData.region.startSec);
                        setCommentDraft({
                          tIn: effectInspectorData.region.startSec,
                          tOut: effectInspectorData.region.endSec,
                          trackId: effectInspectorData.upperClip?.trackId ?? null,
                          clipId: effectInspectorData.upperClip?.id ?? null,
                          rect: null,
                          isPoint: false,
                          anchorClient: null,
                          selectionClientRect: null,
                          initialText: `Change ${effectInspectorData.region.label}: `,
                          composerOpen: true,
                        });
                      }}
                    />
                  </DisclosureSection>
                ) : (
                  <DisclosureSection title="Parameters" defaultOpen>
                    {Object.keys(effectInspectorData.region.params ?? {}).length === 0 ? (
                      <span className="vs-muted text-[12px]">Read-only effect region.</span>
                    ) : (
                      <div className="vs-ro-kv-list">
                        {Object.entries(effectInspectorData.region.params ?? {}).map(([k, v]) => (
                          <div key={k} className="vs-ro-kv-row">
                            <span className="vs-ro-kv-key">{k}</span>
                            <span className="vs-ro-kv-val vs-mono">
                              {typeof v === 'boolean' ? (v ? 'Yes' : 'No') : String(v ?? '')}
                            </span>
                          </div>
                        ))}
                      </div>
                    )}
                    <div className="pt-1">
                      <button
                        type="button"
                        className="vs-btn"
                        onClick={() => {
                          setViewportMode('preview');
                          setPlayheadSec(effectInspectorData.region.startSec);
                          setCommentDraft({
                            tIn: effectInspectorData.region.startSec,
                            tOut: effectInspectorData.region.endSec,
                            trackId: effectInspectorData.upperClip?.trackId ?? null,
                            clipId: effectInspectorData.upperClip?.id ?? null,
                            rect: null,
                            isPoint: false,
                            anchorClient: null,
                            selectionClientRect: null,
                            initialText: `Change ${effectInspectorData.region.label}: `,
                            composerOpen: true,
                          });
                        }}
                      >
                        <IconMessagePlus size={13} stroke={1.75} />
                        <span>Ask to change</span>
                      </button>
                    </div>
                  </DisclosureSection>
                )}
              </div>
            ) : blendInspectorData ? (
              <div
                data-testid="inspector-blend-section"
                data-agent-id={`effect:${blendInspectorData.region.id}`}
                data-inspect-mode="blend"
                className="flex flex-col gap-3 text-[12px]"
              >
                {/* Read-only Blend Identity Header */}
                <div
                  className="flex flex-col gap-1 pb-3"
                  style={{ borderBottom: '1px solid var(--vs-border-subtle)' }}
                >
                  <span className="vs-muted text-[11px]">Cross-track blend</span>
                  <div className="truncate text-[13px] font-semibold" title={blendInspectorData.title}>
                    {blendInspectorData.title}
                  </div>
                </div>

                {/* Strictly Read-Only Blend Section (no manual blend edit controls) */}
                <DisclosureSection title="Blend" defaultOpen>
                  <div className="vs-ro-kv-list">
                    <div className="vs-ro-kv-row">
                      <span className="vs-ro-kv-key">Mode</span>
                      <span className="vs-ro-kv-val" data-testid="blend-inspector-mode">
                        {blendInspectorData.modeLabel}
                      </span>
                    </div>
                    <div className="vs-ro-kv-row">
                      <span className="vs-ro-kv-key">Duration</span>
                      <span className="vs-ro-kv-val vs-mono" data-testid="blend-inspector-duration">
                        {blendInspectorData.region.duration.toFixed(1)}s
                      </span>
                    </div>
                    <div className="vs-ro-kv-row">
                      <span className="vs-ro-kv-key">Curve</span>
                      <span className="vs-ro-kv-val" data-testid="blend-inspector-curve">
                        {formatCurveLabel(blendInspectorData.region.curve)}
                      </span>
                    </div>
                    <div className="vs-ro-kv-row">
                      <span className="vs-ro-kv-key">Align</span>
                      <span className="vs-ro-kv-val" data-testid="blend-inspector-align">
                        {formatAlignLabel(blendInspectorData.region.align)}
                      </span>
                    </div>
                    <div className="vs-ro-kv-row">
                      <span className="vs-ro-kv-key">Upper clip</span>
                      {blendInspectorData.upperClip ? (
                        <button
                          type="button"
                          className="vs-btn vs-btn-ghost text-[12px]"
                          style={{
                            height: '20px',
                            padding: 0,
                            margin: 0,
                            justifyContent: 'flex-end',
                            border: 'none',
                          }}
                          data-testid="blend-inspector-upper-clip"
                          onClick={() => {
                            setPlayheadSec(blendInspectorData.upperClip!.startSec);
                            setSelectedClipId(blendInspectorData.upperClip!.id);
                          }}
                        >
                          {blendInspectorData.upperClip.name}
                        </button>
                      ) : (
                        <span className="vs-ro-kv-val vs-mono" data-testid="blend-inspector-upper-clip">
                          {blendInspectorData.region.upperClipId}
                        </span>
                      )}
                    </div>
                    <div className="vs-ro-kv-row">
                      <span className="vs-ro-kv-key">Lower clip</span>
                      {blendInspectorData.lowerClip ? (
                        <button
                          type="button"
                          className="vs-btn vs-btn-ghost text-[12px]"
                          style={{
                            height: '20px',
                            padding: 0,
                            margin: 0,
                            justifyContent: 'flex-end',
                            border: 'none',
                          }}
                          data-testid="blend-inspector-lower-clip"
                          onClick={() => {
                            setPlayheadSec(blendInspectorData.lowerClip!.startSec);
                            setSelectedClipId(blendInspectorData.lowerClip!.id);
                          }}
                        >
                          {blendInspectorData.lowerClip.name}
                        </button>
                      ) : (
                        <span className="vs-ro-kv-val vs-mono" data-testid="blend-inspector-lower-clip">
                          {blendInspectorData.region.lowerClipId}
                        </span>
                      )}
                    </div>
                  </div>
                </DisclosureSection>
              </div>
            ) : !inspectedContext ? (
              <div className="vs-muted flex flex-col items-center justify-center p-6 text-center text-[12px]">
                Select a clip on the timeline or an item in Library to inspect its details.
              </div>
            ) : (
              <div
                data-testid="readonly-inspector"
                data-inspect-mode={inspectedContext.mode}
                data-agent-id={
                  inspectedContext.clip?.slot?.shotId
                    ? `shot:${inspectedContext.clip.slot.shotId}`
                    : inspectedContext.clip?.id
                      ? `clip:${inspectedContext.clip.id}`
                      : selectedLibraryItem?.id
                        ? `media:${selectedLibraryItem.id}`
                        : undefined
                }
                className="flex flex-col gap-3 text-[12px]"
              >
                {/* Read-only Identity Header */}
                <div
                  className="flex flex-col gap-1 pb-3"
                  style={{ borderBottom: '1px solid var(--vs-border-subtle)' }}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="vs-muted text-[11px]">
                      {inspectedContext.mode === 'library'
                        ? 'Library'
                        : inspectedContext.subtitle}
                    </span>
                    {inspectedContext.mode === 'clip' && statusDisplay && (
                      <span
                        className="vs-status"
                        data-testid="clip-status-display"
                        data-clip-status={statusDisplay.rawStatus}
                      >
                        <span
                          className={`vs-status-dot ${statusDisplay.dotClass}`}
                          aria-hidden="true"
                        />
                        <span>{statusDisplay.label}</span>
                      </span>
                    )}
                    {!statusDisplay && inspectedContext.mode === 'clip' && (
                      <span
                        className="hidden"
                        data-testid="clip-status-display"
                        data-clip-status="none"
                      />
                    )}
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <div
                      className="min-w-0 truncate text-[13px] font-semibold"
                      data-testid="inspector-header-title"
                      title={
                        inspectedContext.mode === 'library'
                          ? 'isRoughCut' in inspectedContext && inspectedContext.isRoughCut
                            ? inspectedContext.title
                            : `${inspectedContext.title} · ${inspectedContext.kindLabel}`
                          : inspectedContext.title
                      }
                    >
                      {inspectedContext.mode === 'library'
                        ? 'isRoughCut' in inspectedContext && inspectedContext.isRoughCut
                          ? inspectedContext.title
                          : `${inspectedContext.title} · ${inspectedContext.kindLabel}`
                        : inspectedContext.title}
                    </div>
                    {inspectedContext.mode === 'clip' &&
                      inspectedContext.clip &&
                      ((inspectedContext.clip.takes && inspectedContext.clip.takes.length > 0) ||
                        (inspectedContext.clip.slot &&
                          (inspectedContext.clip.slot.takes.length > 0 ||
                            inspectedContext.clip.slot.guidePasses.length > 0 ||
                            inspectedContext.clip.slot.keys.length > 0))) && (
                        <button
                          type="button"
                          className="vs-btn shrink-0"
                          style={{ height: '24px', padding: '0 8px', fontSize: '11px' }}
                          data-testid="inspector-compare-takes-btn"
                          onClick={() => setTakesCompareClipId(inspectedContext.clip!.id)}
                        >
                          <IconLayoutColumns size={13} stroke={1.75} />
                          <span>Compare</span>
                        </button>
                      )}
                  </div>
                </div>

                {/* 0a. HTML Overlay Declared Parameters (Read-only + Ask to change in section header) */}
                {inspectedContext.mode === 'clip' && inspectedContext.clip?.overlay && (
                  <DisclosureSection
                    title="Overlay parameters"
                    defaultOpen
                    right={
                      <button
                        type="button"
                        className="vs-btn shrink-0"
                        style={{ height: '22px', padding: '0 7px', fontSize: '11px' }}
                        data-testid={`overlay-ask-change-${inspectedContext.clip.id}`}
                        onClick={() =>
                          askAboutClip(
                            inspectedContext.clip!.id,
                            `Change overlay parameters on ${inspectedContext.clip!.name}: `,
                          )
                        }
                      >
                        <IconMessagePlus size={12} stroke={1.75} />
                        <span>Ask to change</span>
                      </button>
                    }
                  >
                    <OverlayParamsPanel
                      targetId={inspectedContext.clip.id}
                      params={inspectedContext.clip.overlay.manifest.params}
                      values={inspectedContext.clip.overlay.params ?? {}}
                      readOnly
                    />
                  </DisclosureSection>
                )}

                {/* 0b. Shot Slot Section (Render Content Star — strictly Read-Only + Ask) */}
                {inspectedContext.mode === 'clip' && inspectedContext.clip?.slot && (
                  <DisclosureSection title="Shot slot" defaultOpen>
                    <SlotInspectorSection
                      projectSlug={activeProject?.metadata.slug ?? 'domios-demo'}
                      clip={inspectedContext.clip}
                      slot={inspectedContext.clip.slot}
                      fps={activeProject?.metadata.fps ?? 30}
                      mediaBin={activeProject?.mediaBin ?? []}
                      engineLabel={resolveEngineLabel(inspectedContext.generation, matchedAdapter)}
                      recipeLabel={
                        resolveActiveRecipe(inspectedContext.generation, matchedAdapter)?.name ??
                        formatRecipeShortName(inspectedContext.generation?.recipe)
                      }
                      onCommentSlot={(targetClip, shotId, anchor) => {
                        setPlayheadSec(targetClip.startSec);
                        setCommentDraft({
                          tIn: targetClip.startSec,
                          tOut: Number((targetClip.startSec + targetClip.durationSec).toFixed(3)),
                          trackId: targetClip.trackId,
                          clipId: targetClip.id,
                          rect: null,
                          isPoint: false,
                          anchorClient: anchor ?? null,
                          selectionClientRect: null,
                          initialText: `${shotId}: `,
                          composerOpen: true,
                        });
                      }}
                      onAskToHold={(targetClip, shotId, anchor) => {
                        setPlayheadSec(targetClip.startSec);
                        setCommentDraft({
                          tIn: targetClip.startSec,
                          tOut: Number((targetClip.startSec + targetClip.durationSec).toFixed(3)),
                          trackId: targetClip.trackId,
                          clipId: targetClip.id,
                          rect: null,
                          isPoint: false,
                          anchorClient: anchor ?? null,
                          selectionClientRect: null,
                          initialText: `Hold ${shotId}: `,
                          composerOpen: true,
                        });
                      }}
                      onAskToReleaseHold={(targetClip, shotId, anchor) => {
                        setPlayheadSec(targetClip.startSec);
                        setCommentDraft({
                          tIn: targetClip.startSec,
                          tOut: Number((targetClip.startSec + targetClip.durationSec).toFixed(3)),
                          trackId: targetClip.trackId,
                          clipId: targetClip.id,
                          rect: null,
                          isPoint: false,
                          anchorClient: anchor ?? null,
                          selectionClientRect: null,
                          initialText: `Release hold on ${shotId}: `,
                          composerOpen: true,
                        });
                      }}
                      onAskToGenerate={askToGenerate}
                      onAskToUseTake={askToUseTake}
                    />
                  </DisclosureSection>
                )}

                {/* 0c. Linked Audio Section (Read-only Audio App-Link provenance + Open linked app) */}
                {inspectedContext.mode === 'clip' && inspectedContext.clip?.appLink && (() => {
                  const link = inspectedContext.clip.appLink;
                  const appDisplay = formatLinkedAppName(link.app);
                  const projectDisplay =
                    link.title?.trim() || formatLinkedAppName(link.project);
                  const targetDisplay =
                    link.target === 'mix'
                      ? 'Mix'
                      : link.target.startsWith('stem:')
                        ? `${formatLinkedAppName(link.target.slice(5))} stem`
                        : link.target;
                  const followDisplay = link.follow === 'pinned' ? 'Pinned' : 'Latest';
                  const isBehind = link.follow === 'pinned' && Boolean(link.newerRevisionAvailable);
                  return (
                    <DisclosureSection title="Linked audio" defaultOpen>
                      <div
                        data-testid="inspector-linked-audio-section"
                        data-agent-id="inspector-linked-audio"
                        className="flex flex-col gap-2"
                      >
                        <div className="vs-ro-kv-list">
                          <div className="vs-ro-kv-row">
                            <span className="vs-ro-kv-key">App</span>
                            <span
                              className="vs-ro-kv-val"
                              data-testid="linked-audio-app"
                              data-app-slug={link.app}
                              title={link.app}
                            >
                              {appDisplay}
                            </span>
                          </div>
                          <div className="vs-ro-kv-row">
                            <span className="vs-ro-kv-key">Project</span>
                            <span
                              className="vs-ro-kv-val"
                              data-testid="linked-audio-project"
                              title={link.project}
                            >
                              {projectDisplay}
                            </span>
                          </div>
                          <div className="vs-ro-kv-row">
                            <span className="vs-ro-kv-key">Target</span>
                            <span
                              className="vs-ro-kv-val"
                              data-testid="linked-audio-target"
                              title={link.target}
                            >
                              {targetDisplay}
                            </span>
                          </div>
                          <div className="vs-ro-kv-row">
                            <span className="vs-ro-kv-key">Revision</span>
                            <span
                              className="vs-ro-kv-val vs-mono"
                              data-testid="linked-audio-revision"
                            >
                              rev {link.revision}
                            </span>
                          </div>
                          <div className="vs-ro-kv-row">
                            <span className="vs-ro-kv-key">Follow</span>
                            <span
                              className="vs-ro-kv-val"
                              data-testid="linked-audio-follow"
                            >
                              {followDisplay}
                            </span>
                          </div>
                        </div>

                        {isBehind && (
                          <div
                            className="vs-linked-audio-notice"
                            data-testid="inspector-linked-audio-newer"
                            role="status"
                          >
                            <span className="vs-status-dot vs-status-dot-warn" aria-hidden="true" />
                            <span>
                              {typeof link.latestRevision === 'number'
                                ? `Newer revision available (rev ${link.latestRevision})`
                                : 'Newer revision available'}
                            </span>
                          </div>
                        )}

                        <div className="pt-0.5">
                          <button
                            type="button"
                            className="vs-btn"
                            data-testid="inspector-open-linked-app-btn"
                            onClick={() => void openLinkedAudioClip(inspectedContext.clip!.id)}
                          >
                            <IconExternalLink size={13} stroke={1.75} />
                            <span>Open in {appDisplay}</span>
                          </button>
                        </div>
                      </div>
                    </DisclosureSection>
                  );
                })()}

                {/* 0d. Generalized Layer Compositing (Strictly Read-Only + Comment) */}
                {inspectedContext.mode === 'clip' &&
                  inspectedContext.clip &&
                  clipHasCompositing(inspectedContext.clip, {
                    canvasWidth: activeProject?.metadata.canvas.width ?? 1920,
                    canvasHeight: activeProject?.metadata.canvas.height ?? 1080,
                  }) && (
                    <DisclosureSection title="Compositing" defaultOpen>
                      <CompositingInspectorSection
                        clip={inspectedContext.clip}
                        playheadSec={playheadSec}
                        canvasWidth={activeProject?.metadata.canvas.width ?? 1920}
                        canvasHeight={activeProject?.metadata.canvas.height ?? 1080}
                        beatsPerBar={activeProject?.beatGrid?.beatsPerBar}
                        onCommentCompositing={(targetClip) => {
                          const anchorSec =
                            playheadSec >= targetClip.startSec &&
                            playheadSec <= targetClip.startSec + targetClip.durationSec
                              ? playheadSec
                              : targetClip.startSec;
                          setViewportMode('preview');
                          setPlayheadSec(anchorSec);
                          setCommentDraft({
                            tIn: targetClip.startSec,
                            tOut: Number((targetClip.startSec + targetClip.durationSec).toFixed(3)),
                            trackId: targetClip.trackId,
                            clipId: targetClip.id,
                            rect: null,
                            isPoint: false,
                            anchorClient: null,
                            selectionClientRect: null,
                            initialText: `Compositing on ${targetClip.name}: `,
                            composerOpen: true,
                          });
                        }}
                        onJumpToTime={(absTimeSec) => {
                          setViewportMode('preview');
                          setPlayheadSec(absTimeSec);
                        }}
                      />
                    </DisclosureSection>
                  )}

                {/* 1. Details (Read-Only) */}
                <DisclosureSection title="Details" defaultOpen>
                  {('customSourceNote' in inspectedContext && inspectedContext.customSourceNote
                    ? inspectedContext.customSourceNote
                    : sourceTransportLine) && (
                    <div
                      className="vs-muted text-[11px]"
                      data-testid="inspector-source-transport"
                    >
                      {'customSourceNote' in inspectedContext && inspectedContext.customSourceNote
                        ? inspectedContext.customSourceNote
                        : sourceTransportLine}
                    </div>
                  )}
                  <div className="vs-ro-kv-list">
                    <div className="vs-ro-kv-row">
                      <span className="vs-ro-kv-key">Kind</span>
                      <span className="vs-ro-kv-val">{inspectedContext.kindLabel}</span>
                    </div>

                    {inspectedContext.width && inspectedContext.height && (
                      <div className="vs-ro-kv-row">
                        <span className="vs-ro-kv-key">Resolution</span>
                        <span className="vs-ro-kv-val vs-mono">
                          {inspectedContext.width}×{inspectedContext.height}
                        </span>
                      </div>
                    )}

                    {typeof inspectedContext.durationSec === 'number' && (
                      <div className="vs-ro-kv-row">
                        <span className="vs-ro-kv-key">Duration</span>
                        <span className="vs-ro-kv-val vs-mono">
                          {formatLibraryDuration(inspectedContext.durationSec)}
                        </span>
                      </div>
                    )}

                    {inspectedContext.clipRange && (
                      <div className="vs-ro-kv-row">
                        <span className="vs-ro-kv-key">Range</span>
                        <span className="vs-ro-kv-val vs-mono">
                          {formatLibraryDuration(inspectedContext.clipRange.startSec)}–
                          {formatLibraryDuration(inspectedContext.clipRange.endSec)}
                        </span>
                      </div>
                    )}

                    {inspectedContext.fps && (
                      <div className="vs-ro-kv-row">
                        <span className="vs-ro-kv-key">Frame rate</span>
                        <span className="vs-ro-kv-val vs-mono">
                          {inspectedContext.fps} fps
                        </span>
                      </div>
                    )}

                    {formatFileSize(inspectedContext.sizeBytes) && (
                      <div className="vs-ro-kv-row">
                        <span className="vs-ro-kv-key">File size</span>
                        <span className="vs-ro-kv-val vs-mono">
                          {formatFileSize(inspectedContext.sizeBytes)}
                        </span>
                      </div>
                    )}

                    {statusDisplay && !inspectedContext.clip?.slot && (
                      <div className="vs-ro-kv-row">
                        <span className="vs-ro-kv-key">Status</span>
                        <span className="vs-status">
                          <span
                            className={`vs-status-dot ${statusDisplay.dotClass}`}
                            aria-hidden="true"
                          />
                          <span>{statusDisplay.label}</span>
                        </span>
                      </div>
                    )}
                    {inspectedContext.mode === 'clip' && inspectedContext.clip && (() => {
                      const c = inspectedContext.clip!;
                      const trackClips = (activeProject?.timeline.clips ?? [])
                        .filter((x) => x.trackId === c.trackId)
                        .sort((a, b) => a.startSec - b.startSec);
                      const idx = trackClips.findIndex((x) => x.id === c.id);
                      const prevClip = idx > 0 ? trackClips[idx - 1] : null;
                      const nextClip = idx >= 0 && idx < trackClips.length - 1 ? trackClips[idx + 1] : null;
                      const shortId = (clipObj: TimelineClip) =>
                        clipObj.slot?.shotId || clipObj.name;
                      const fmtTr = (tr?: { type: string; durationSec: number } | null) => {
                        if (!tr || tr.durationSec <= 0) return 'Cut';
                        const name =
                          tr.type === 'fade_black'
                            ? 'Fade black'
                            : tr.type.charAt(0).toUpperCase() + tr.type.slice(1);
                        return `${name} · ${tr.durationSec.toFixed(1)}s`;
                      };
                      const openCutOrAsk = (edge: 'in' | 'out') => {
                        if (edge === 'in' && prevClip) {
                          window.dispatchEvent(
                            new CustomEvent('vs:open-cut-transition', {
                              detail: { leftClipId: prevClip.id, rightClipId: c.id },
                            }),
                          );
                          return;
                        }
                        if (edge === 'out' && nextClip) {
                          window.dispatchEvent(
                            new CustomEvent('vs:open-cut-transition', {
                              detail: { leftClipId: c.id, rightClipId: nextClip.id },
                            }),
                          );
                          return;
                        }
                        askAboutTransition(
                          c.id,
                          edge === 'in' ? 'Start' : shortId(c),
                          edge === 'in' ? shortId(c) : 'End',
                        );
                      };
                      return (
                        <>
                          <div className="vs-ro-kv-row">
                            <span className="vs-ro-kv-key">Transition in</span>
                            <button
                              type="button"
                              className="vs-ro-kv-val cursor-pointer bg-transparent p-0 text-right underline decoration-dotted underline-offset-2"
                              data-testid="inspector-transition-in"
                              aria-label={`Inspect transition in for ${c.name}`}
                              onClick={() => openCutOrAsk('in')}
                            >
                              {fmtTr(c.transitionIn)}
                            </button>
                          </div>
                          <div className="vs-ro-kv-row">
                            <span className="vs-ro-kv-key">Transition out</span>
                            <button
                              type="button"
                              className="vs-ro-kv-val cursor-pointer bg-transparent p-0 text-right underline decoration-dotted underline-offset-2"
                              data-testid="inspector-transition-out"
                              aria-label={`Inspect transition out for ${c.name}`}
                              onClick={() => openCutOrAsk('out')}
                            >
                              {fmtTr(nextClip?.transitionIn ?? c.transitionOut)}
                            </button>
                          </div>
                        </>
                      );
                    })()}
                  </div>

                  {inspectedContext.filePath && (() => {
                    const displayPath = formatDisplayLibraryPath(
                      inspectedContext.relPath,
                      inspectedContext.filePath,
                      studioConfig?.libraries ?? [],
                    );
                    return (
                      <div className="flex flex-col gap-1 pt-1">
                        <span className="vs-field-label">File path</span>
                        <div className="vs-ro-path-row">
                          <span
                            className="vs-ro-path-text"
                            data-testid="inspector-file-path"
                            title={displayPath || inspectedContext.relPath || ''}
                          >
                            {displayPath}
                          </span>
                          <button
                            type="button"
                            className="vs-btn vs-btn-ghost vs-btn-icon shrink-0"
                            style={{ width: '22px', height: '22px', minWidth: '22px' }}
                            data-testid="inspector-copy-path"
                            aria-label="Copy path"
                            title={copiedPath ? 'Copied' : 'Copy full path'}
                            onClick={() => void handleCopyPath(inspectedContext.filePath!)}
                          >
                            {copiedPath ? (
                              <IconCheck size={13} stroke={1.75} />
                            ) : (
                              <IconCopy size={13} stroke={1.75} />
                            )}
                          </button>
                        </div>
                      </div>
                    );
                  })()}
                </DisclosureSection>

                {/* 2. References (Strictly Read-Only — NO Add Reference button, NO owner camera export) */}
                {inspectedContext.refs.length > 0 && (
                  <DisclosureSection title="References" defaultOpen>
                    <AdapterReferencesSection
                      projectSlug={activeProject?.metadata.slug ?? 'domios-demo'}
                      clip={inspectedContext.clip}
                      refs={inspectedContext.refs}
                      adapter={matchedAdapter}
                      mediaBin={activeProject?.mediaBin ?? []}
                      frameIndexing={frameIndexing}
                      lintIssues={lintIssues}
                      onPreviewRef={(item) => setPreviewRefItem(item)}
                      onAskRestoreOriginalRef={
                        inspectedContext.clip
                          ? () => askToRestoreOriginalRef(inspectedContext.clip!.id)
                          : undefined
                      }
                    />
                  </DisclosureSection>
                )}

                {/* 3. Generation (Adapter-Driven Read-Only Provenance, Params + "· changed" & Regenerate) */}
                {inspectedContext.isGenerated && (
                  <DisclosureSection title="Generation" defaultOpen>
                    <AdapterGenerationSection
                      clip={inspectedContext.clip}
                      generation={inspectedContext.generation}
                      adapter={matchedAdapter}
                      renderNodes={studioConfig?.renderNodes ?? []}
                      refs={inspectedContext.refs}
                      fallbackPrompt={inspectedContext.fallbackPrompt}
                      provenance={inspectedContext.provenance}
                      actor={inspectedContext.actor}
                      shotCard={inspectedContext.shotCard}
                      addedAt={inspectedContext.addedAt}
                      onRegenerate={
                        inspectedContext.clip
                          ? () => openRegenerateComment(inspectedContext.clip!.id, { isRetry: false })
                          : undefined
                      }
                      onRetry={
                        inspectedContext.clip
                          ? () => openRegenerateComment(inspectedContext.clip!.id, { isRetry: true })
                          : undefined
                      }
                    />
                  </DisclosureSection>
                )}

                {/* 4. Shot Card (Read-Only user-defined stage & gate verdicts — zero hardcoded gate names) */}
                {shotDisplay && (
                  <DisclosureSection title="Shot" defaultOpen>
                    <ShotCardInspectorSection shotDisplay={shotDisplay} />
                  </DisclosureSection>
                )}

                {/* 4. Used on Timeline (Clickable jump to Preview + playhead + clip select) */}
                <DisclosureSection title="Used on timeline" defaultOpen>
                  <div
                    data-testid="inspector-usages-section"
                    className="flex flex-col gap-1.5"
                  >
                    {inspectedContext.usages.length === 0 ? (
                      <span className="vs-muted text-[12px]">Not used yet.</span>
                    ) : (
                      inspectedContext.usages.map((usage) => (
                        <button
                          key={`${usage.clipId}-${usage.startSec}`}
                          type="button"
                          data-testid={`inspector-usage-${usage.clipId}`}
                          className="vs-ro-link-row"
                          onClick={() => handleJumpToUsage(usage)}
                        >
                          <span className="truncate">
                            {usage.clipName} · {usage.trackName}
                          </span>
                          <span className="vs-mono vs-muted shrink-0 text-[11px]">
                            {formatLibraryDuration(usage.startSec)}–
                            {formatLibraryDuration(usage.endSec)}
                          </span>
                        </button>
                      ))
                    )}
                  </div>
                </DisclosureSection>

                {/* 5. Renders (for render items) */}
                {inspectedContext.isRender && (
                  <DisclosureSection title="Renders" defaultOpen>
                    <div
                      data-testid="inspector-renders-section"
                      className="vs-ro-kv-list"
                    >
                      <div className="vs-ro-kv-row">
                        <span className="vs-ro-kv-key">Preset</span>
                        <span className="vs-ro-kv-val">
                          {inspectedContext.renderJob
                            ? formatPresetName(inspectedContext.renderJob.preset)
                            : inferRenderPresetFromFilename(inspectedContext.title)}
                        </span>
                      </div>
                      {formatFileSize(inspectedContext.sizeBytes) && (
                        <div className="vs-ro-kv-row">
                          <span className="vs-ro-kv-key">File size</span>
                          <span className="vs-ro-kv-val vs-mono">
                            {formatFileSize(inspectedContext.sizeBytes)}
                          </span>
                        </div>
                      )}
                      {(inspectedContext.renderJob?.completedAt ||
                        inspectedContext.addedAt) && (
                        <div className="vs-ro-kv-row">
                          <span className="vs-ro-kv-key">Rendered</span>
                          <span className="vs-ro-kv-val vs-mono">
                            {formatDateTime(
                              inspectedContext.renderJob?.completedAt ||
                                inspectedContext.addedAt,
                            )}
                          </span>
                        </div>
                      )}
                      {inspectedContext.renderJob?.audioVerified && (
                        <div className="vs-ro-kv-row">
                          <span className="vs-ro-kv-key">Audio check</span>
                          <span className="vs-status">
                            <span
                              className={`vs-status-dot ${
                                inspectedContext.renderJob.audioVerified.ok
                                  ? 'vs-status-dot-ok'
                                  : 'vs-status-dot-warn'
                              }`}
                              aria-hidden="true"
                            />
                            <span>
                              {inspectedContext.renderJob.audioVerified.summary}
                            </span>
                          </span>
                        </div>
                      )}
                    </div>
                  </DisclosureSection>
                )}
              </div>
            )}
          </>
        )}

        {/* Strictly Read-Only Captions Tab (no inline edit/add/delete inputs) */}
        {tab === 'captions' && (
          <div
            data-testid="readonly-captions-panel"
            data-agent-id="inspector-captions"
            className="flex flex-col gap-2 text-[12px]"
          >
            <p className="vs-muted m-0 text-[11px]">
              Click a caption to jump playhead. Leave a comment to request edits.
            </p>

            {!activeCaptionTrack || activeCaptionTrack.cues.length === 0 ? (
              <div className="vs-muted p-5 text-center text-[12px]">
                No caption cues in this project.
              </div>
            ) : (
              <div className="flex flex-col gap-1.5">
                {activeCaptionTrack.cues.map((cue) => {
                  const isActive =
                    playheadSec >= cue.startSec && playheadSec <= cue.endSec;
                  return (
                    <button
                      key={cue.id}
                      type="button"
                      data-testid={`caption-cue-${cue.id}`}
                      data-agent-id={`caption:${cue.id}`}
                      className="flex w-full flex-col gap-1 rounded-md p-2 text-left"
                      style={{
                        border: isActive
                          ? '1px solid var(--vs-accent)'
                          : '1px solid var(--vs-border-subtle)',
                        background: isActive
                          ? 'var(--vs-surface-selected)'
                          : 'var(--vs-surface-elevated)',
                        color: 'var(--vs-fg)',
                        cursor: 'pointer',
                      }}
                      onClick={() => {
                        setViewportMode('preview');
                        setPlayheadSec(cue.startSec + 0.05);
                      }}
                    >
                      <span className="vs-mono vs-muted text-[11px]">
                        {formatLibraryDuration(cue.startSec)}–
                        {formatLibraryDuration(cue.endSec)}
                        {cue.speaker ? ` · ${cue.speaker}` : ''}
                      </span>
                      <span className="text-[12px] leading-snug">{cue.text}</span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* C12 Changes Tab (Owner-Only Undo + Agent "Ask to revert") */}
        {renderInspectorChanges(scope)}
      </div>

      {previewRefItem && (
        <RefPreviewPopover
          item={previewRefItem}
          onClose={() => setPreviewRefItem(null)}
        />
      )}
    </aside>
  );
};

export default InspectorPanel;
