import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  IconPlus,
  IconSearch,
  IconUpload,
  IconX,
} from '@tabler/icons-react';
import { type LibraryItemUsage } from '../../shared/api-contract';


import { MediaContextMenu, type MediaContextTarget } from './MediaContextMenu';
import './LibraryView.css';

import {
  LIBRARY_DRAG_MIME,
  FILTER_CHIPS,
  isItemPreviewRender,
  formatImportRefusal,
  isNonMediaLibraryFile,
  formatLibraryDuration,
  formatLibraryItemMeta,
  isItemVideoPreviewable,
  isItemAudioPreviewable,
  resolveItemStreamUrl,
  resolveItemThumbUrl,
  sampleWaveformBars,
  filterAndSortLibraryItems,
  renderKindIcon,
  createTileDragGhost,
} from './library-model';
import type {
  LibraryFilterKind,
  LibraryViewItem,
  LibraryDragPayload,
  LibraryViewProps,
} from './library-model';
import { LibraryTile } from './LibraryTile';
export * from './library-model';

// ============================================================================
// Main LibraryView Component
// ============================================================================

export const LibraryView: React.FC<LibraryViewProps> = ({
  projectSlug,
  items,
  renders,
  projectOptions,
  destinationOptions,
  selectedIds,
  onSelect,
  onJumpToClip,
  onDragStartItem,
  onDragEndItem,
  activeKind: controlledKind,
  onActiveKindChange,
  searchQuery: controlledSearchQuery,
  onSearchQueryChange,
  initialScrollTop,
  onScrollTopChange,
  loading = false,
  error = null,
  onRetry,
  onAddFiles,
  onUseOnTimeline,
  onNotify,
  importFeedbackItems,
  onDismissImportFeedback,
  hostDragActive = false,
  onLoadRenders,
  className,
}) => {
  const [internalKind, setInternalKind] = useState<LibraryFilterKind>('all');
  const [internalSearchQuery, setInternalSearchQuery] = useState('');
  const [failedThumbIds, setFailedThumbIds] = useState<Record<string, boolean>>({});
  const [playingItemId, setPlayingItemId] = useState<string | null>(null);
  const [modalItem, setModalItem] = useState<LibraryViewItem | null>(null);
  const [renderProjectFilter, setRenderProjectFilter] = useState<string>('all');
  const [renderDestinationFilter, setRenderDestinationFilter] = useState<string>('all');
  const [osDragOver, setOsDragOver] = useState(false);
  const [contextMenu, setContextMenu] = useState<{
    item: LibraryViewItem;
    x: number;
    y: number;
  } | null>(null);

  const activeKind = controlledKind ?? internalKind;
  const setActiveKind = useCallback(
    (next: LibraryFilterKind) => {
      if (onActiveKindChange) {
        onActiveKindChange(next);
      } else {
        setInternalKind(next);
      }
    },
    [onActiveKindChange],
  );

  const searchQuery = controlledSearchQuery ?? internalSearchQuery;
  const setSearchQuery = useCallback(
    (next: string) => {
      if (onSearchQueryChange) {
        onSearchQueryChange(next);
      } else {
        setInternalSearchQuery(next);
      }
    },
    [onSearchQueryChange],
  );

  const bodyRef = useRef<HTMLDivElement | null>(null);
  const gridRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const dragDepthRef = useRef(0);
  const anchorIndexRef = useRef<number>(0);
  const audioPlayerRef = useRef<HTMLAudioElement | null>(null);

  useLayoutEffect(() => {
    if (bodyRef.current && typeof initialScrollTop === 'number' && initialScrollTop > 0) {
      bodyRef.current.scrollTop = initialScrollTop;
    }
  }, [initialScrollTop]);

  // Refresh cross-project renders index when switching to Renders
  useEffect(() => {
    if (activeKind === 'render' && onLoadRenders) {
      void onLoadRenders();
    }
  }, [activeKind, onLoadRenders]);

  // Exclude non-media sidecar/manifest files before computing kind counts
  const mediaItems = useMemo(
    () => items.filter((item) => !isNonMediaLibraryFile(item)),
    [items],
  );

  // Merge cross-project final renders with current project final renders (newest first)
  const mergedFinalRenders = useMemo(() => {
    const byKey = new Map<string, LibraryViewItem>();
    const pushIfFinal = (entry: LibraryViewItem) => {
      if (isNonMediaLibraryFile(entry)) return;
      if (entry.kind !== 'render' || isItemPreviewRender(entry)) return;
      const key = `${entry.projectSlug || projectSlug}::${entry.relPath || entry.id}`;
      if (!byKey.has(key)) {
        byKey.set(key, entry);
      }
    };
    if (renders) {
      for (const r of renders) pushIfFinal(r);
    }
    for (const m of mediaItems) pushIfFinal(m);
    return Array.from(byKey.values()).sort((a, b) => {
      const ta = Date.parse(a.exportedAt || a.addedAt) || 0;
      const tb = Date.parse(b.exportedAt || b.addedAt) || 0;
      if (tb !== ta) return tb - ta;
      return a.name.localeCompare(b.name);
    });
  }, [mediaItems, projectSlug, renders]);

  // Per-kind counts (zero-count chips stay hidden, except Renders stays available when renders exist or endpoint is active)
  const countsByKind = useMemo(() => {
    const counts: Record<LibraryFilterKind, number> = {
      all: mediaItems.length,
      image: 0,
      video: 0,
      audio: 0,
      scene: 0,
      generated: 0,
      reference: 0,
      render: mergedFinalRenders.length,
      preview: 0,
    };
    for (const item of mediaItems) {
      if (item.kind === 'render') {
        if (isItemPreviewRender(item)) {
          counts.preview += 1;
        }
      } else if (item.kind in counts) {
        counts[item.kind] += 1;
      }
    }
    return counts;
  }, [mediaItems, mergedFinalRenders.length]);

  // Visible chips: hide zero-count kind chips; keep Renders visible whenever renders exist or cross-project renders are wired
  const visibleChips = useMemo(
    () =>
      FILTER_CHIPS.filter((chip) => {
        if (chip.id === 'all') return mediaItems.length > 0 || mergedFinalRenders.length > 0;
        if (chip.id === 'render') {
          return countsByKind.render > 0 || Boolean(renders) || activeKind === 'render';
        }
        return countsByKind[chip.id] > 0;
      }),
    [activeKind, countsByKind, mediaItems.length, mergedFinalRenders.length, renders],
  );

  // Keep effective filter valid if items drop to 0 for a kind
  const effectiveKind: LibraryFilterKind =
    activeKind === 'all' ||
    activeKind === 'render' ||
    countsByKind[activeKind] > 0
      ? activeKind
      : 'all';

  const renderProjectChoices = useMemo(() => {
    const map = new Map<string, string>();
    if (projectOptions) {
      for (const opt of projectOptions) {
        map.set(opt.slug, opt.title || opt.slug);
      }
    }
    for (const r of mergedFinalRenders) {
      const slug = r.projectSlug || projectSlug;
      if (!map.has(slug)) {
        map.set(slug, r.projectTitle || slug);
      }
    }
    return Array.from(map.entries()).map(([slug, title]) => ({ slug, title }));
  }, [mergedFinalRenders, projectOptions, projectSlug]);

  const renderDestinationChoices = useMemo(() => {
    const map = new Map<string, string>();
    if (destinationOptions) {
      for (const d of destinationOptions) {
        map.set(d.id, d.name);
      }
    }
    for (const r of mergedFinalRenders) {
      const id = r.destinationId || r.destinationName;
      if (id && !map.has(id)) {
        map.set(id, r.destinationName || id);
      }
    }
    return Array.from(map.entries()).map(([id, name]) => ({ id, name }));
  }, [destinationOptions, mergedFinalRenders]);

  const visibleItems = useMemo(() => {
    if (effectiveKind === 'render') {
      const base = filterAndSortLibraryItems(mergedFinalRenders, 'render', searchQuery);
      return base.filter((item) => {
        if (renderProjectFilter !== 'all') {
          const slug = item.projectSlug || projectSlug;
          if (slug !== renderProjectFilter) return false;
        }
        if (renderDestinationFilter !== 'all') {
          const destKey = item.destinationId || item.destinationName || '';
          if (destKey !== renderDestinationFilter) return false;
        }
        return true;
      });
    }
    return filterAndSortLibraryItems(mediaItems, effectiveKind, searchQuery);
  }, [
    effectiveKind,
    mediaItems,
    mergedFinalRenders,
    projectSlug,
    renderDestinationFilter,
    renderProjectFilter,
    searchQuery,
  ]);

  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);

  const stopAudioElement = useCallback(() => {
    if (audioPlayerRef.current) {
      audioPlayerRef.current.pause();
      audioPlayerRef.current.src = '';
      audioPlayerRef.current = null;
    }
  }, []);

  const stopInlinePlayback = useCallback(
    (id?: string) => {
      if (id && playingItemId !== id) return;
      stopAudioElement();
      setPlayingItemId(null);
    },
    [playingItemId, stopAudioElement],
  );

  const handleToggleInlinePlay = useCallback(
    (item: LibraryViewItem, startRatio?: number) => {
      if (playingItemId === item.id) {
        stopInlinePlayback(item.id);
        return;
      }

      stopAudioElement();
      const streamUrl = resolveItemStreamUrl(projectSlug, item);
      if (!streamUrl) return;

      if (isItemAudioPreviewable(item)) {
        if (typeof Audio !== 'undefined') {
          const audio = new Audio(streamUrl);
          audioPlayerRef.current = audio;
          const seekAndPlay = () => {
            if (
              typeof startRatio === 'number' &&
              Number.isFinite(audio.duration) &&
              audio.duration > 0
            ) {
              audio.currentTime = startRatio * audio.duration;
            }
            audio.play().catch(() => {
              // Ignore browser autoplay rejection
            });
          };
          audio.addEventListener('loadedmetadata', seekAndPlay, { once: true });
          audio.addEventListener('ended', () => {
            setPlayingItemId((cur) => (cur === item.id ? null : cur));
          });
          audio.play().catch(() => {
            // Will retry on loadedmetadata if needed
          });
        }
        setPlayingItemId(item.id);
        return;
      }

      if (isItemVideoPreviewable(item)) {
        setPlayingItemId(item.id);
      }
    },
    [playingItemId, projectSlug, stopAudioElement, stopInlinePlayback],
  );

  // Cleanup audio on unmount
  useEffect(() => {
    return () => {
      stopAudioElement();
    };
  }, [stopAudioElement]);

  // Global Esc closes modal or stops inline playback
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (modalItem) {
        e.preventDefault();
        e.stopPropagation();
        setModalItem(null);
      } else if (playingItemId) {
        e.preventDefault();
        e.stopPropagation();
        stopInlinePlayback();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [modalItem, playingItemId, stopInlinePlayback]);

  const handleThumbError = useCallback((id: string) => {
    setFailedThumbIds((prev) => (prev[id] ? prev : { ...prev, [id]: true }));
  }, []);

  const handleTileClick = useCallback(
    (item: LibraryViewItem, e: React.MouseEvent<HTMLDivElement>) => {
      const idx = visibleItems.findIndex((i) => i.id === item.id);
      if (idx === -1) return;

      if (e.shiftKey && visibleItems.length > 0) {
        const start = Math.min(anchorIndexRef.current, idx);
        const end = Math.max(anchorIndexRef.current, idx);
        const rangeIds = visibleItems.slice(start, end + 1).map((i) => i.id);
        const merged = e.ctrlKey || e.metaKey
          ? Array.from(new Set([...selectedIds, ...rangeIds]))
          : rangeIds;
        onSelect(merged);
      } else if (e.ctrlKey || e.metaKey) {
        anchorIndexRef.current = idx;
        if (selectedSet.has(item.id)) {
          onSelect(selectedIds.filter((id) => id !== item.id));
        } else {
          onSelect([...selectedIds, item.id]);
        }
      } else {
        anchorIndexRef.current = idx;
        onSelect([item.id]);
      }

      gridRef.current?.focus();
    },
    [onSelect, selectedIds, selectedSet, visibleItems],
  );

  const handleTileDoubleClick = useCallback(
    (item: LibraryViewItem) => {
      stopInlinePlayback();
      setModalItem(item);
    },
    [stopInlinePlayback],
  );

  const handleTileDragStart = useCallback(
    (item: LibraryViewItem, e: React.DragEvent<HTMLDivElement>) => {
      const payload: LibraryDragPayload = {
        id: item.id,
        kind: item.kind,
        name: item.name,
        relPath: item.relPath,
        durationSec: item.durationSec,
        width: item.width,
        height: item.height,
        sceneId: item.sceneId,
        role: item.role,
        mimeType: item.mimeType,
      };
      e.dataTransfer.setData(LIBRARY_DRAG_MIME, JSON.stringify(payload));
      e.dataTransfer.setData('application/x-studio-media-id', item.id);
      e.dataTransfer.effectAllowed = 'copy';

      if (typeof document !== 'undefined' && typeof e.dataTransfer.setDragImage === 'function') {
        const thumbUrl = failedThumbIds[item.id] ? null : resolveItemThumbUrl(projectSlug, item);
        const ghost = createTileDragGhost(item.name, thumbUrl);
        e.dataTransfer.setDragImage(ghost, 60, 34);
        window.requestAnimationFrame(() => {
          ghost.remove();
        });
      }

      onDragStartItem?.(item, e);
    },
    [failedThumbIds, onDragStartItem, projectSlug],
  );

  const computeGridColumnCount = (): number => {
    const gridEl = gridRef.current;
    if (!gridEl) return 4;
    const width = gridEl.clientWidth;
    if (width <= 0) return 4;
    // Matches grid-template-columns: repeat(auto-fill, minmax(168px, 1fr)) with 12px gap
    return Math.max(1, Math.floor((width + 12) / (168 + 12)));
  };

  const handleGridKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (visibleItems.length === 0) return;

    const currentId = selectedIds[selectedIds.length - 1];
    let currentIdx = visibleItems.findIndex((i) => i.id === currentId);
    if (currentIdx === -1) currentIdx = 0;

    if (e.key === ' ' || e.code === 'Space') {
      e.preventDefault();
      const target = visibleItems[currentIdx];
      if (target && (isItemVideoPreviewable(target) || isItemAudioPreviewable(target))) {
        handleToggleInlinePlay(target);
      }
      return;
    }

    if (e.key === 'Enter') {
      e.preventDefault();
      const target = visibleItems[currentIdx];
      if (target) {
        stopInlinePlayback();
        setModalItem(target);
      }
      return;
    }

    if (e.key === 'Escape') {
      if (playingItemId) {
        e.preventDefault();
        stopInlinePlayback();
      }
      return;
    }

    const cols = computeGridColumnCount();
    let nextIdx: number | null = null;
    if (e.key === 'ArrowRight') nextIdx = Math.min(visibleItems.length - 1, currentIdx + 1);
    else if (e.key === 'ArrowLeft') nextIdx = Math.max(0, currentIdx - 1);
    else if (e.key === 'ArrowDown') nextIdx = Math.min(visibleItems.length - 1, currentIdx + cols);
    else if (e.key === 'ArrowUp') nextIdx = Math.max(0, currentIdx - cols);

    if (nextIdx !== null) {
      e.preventDefault();
      if (e.shiftKey) {
        const start = Math.min(anchorIndexRef.current, nextIdx);
        const end = Math.max(anchorIndexRef.current, nextIdx);
        onSelect(visibleItems.slice(start, end + 1).map((i) => i.id));
      } else {
        anchorIndexRef.current = nextIdx;
        onSelect([visibleItems[nextIdx].id]);
      }
    }
  };

  const handleShowDuplicateItem = useCallback(
    (assetId: string) => {
      setActiveKind('all');
      setSearchQuery('');
      onSelect([assetId]);
      window.requestAnimationFrame(() => {
        const el = bodyRef.current?.querySelector(`[data-library-item-id="${assetId}"]`);
        if (el instanceof HTMLElement) {
          el.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
      });
    },
    [onSelect, setActiveKind, setSearchQuery],
  );

  const hasOsFiles = (dt: DataTransfer | null): boolean => {
    if (!dt) return false;
    return Array.from(dt.types || []).includes('Files');
  };

  const handleOsDragEnter = (e: React.DragEvent<HTMLElement>) => {
    if (!onAddFiles || !hasOsFiles(e.dataTransfer)) return;
    e.preventDefault();
    dragDepthRef.current += 1;
    setOsDragOver(true);
  };

  const handleOsDragOver = (e: React.DragEvent<HTMLElement>) => {
    if (!onAddFiles || !hasOsFiles(e.dataTransfer)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    if (!osDragOver) setOsDragOver(true);
  };

  const handleOsDragLeave = (e: React.DragEvent<HTMLElement>) => {
    if (!onAddFiles || !hasOsFiles(e.dataTransfer)) return;
    e.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setOsDragOver(false);
    }
  };

  const handleOsDrop = (e: React.DragEvent<HTMLElement>) => {
    if (!onAddFiles || !hasOsFiles(e.dataTransfer)) return;
    e.preventDefault();
    dragDepthRef.current = 0;
    setOsDragOver(false);
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      void onAddFiles(e.dataTransfer.files);
    }
  };

  const handleOpenContextMenu = useCallback(
    (item: LibraryViewItem, pos: { x: number; y: number }) => {
      setContextMenu({ item, x: pos.x, y: pos.y });
    },
    [],
  );

  const emptyMessage = useMemo(() => {
    if (effectiveKind === 'render') return 'No finished renders yet.';
    if (items.length === 0) return 'Drop files here or use Add files to import media.';
    if (effectiveKind !== 'all') {
      const chip = FILTER_CHIPS.find((c) => c.id === effectiveKind);
      return `No ${chip?.emptyNoun ?? effectiveKind} yet.`;
    }
    return 'No matching media yet.';
  }, [effectiveKind, items.length]);

  const modalStreamUrl = modalItem ? resolveItemStreamUrl(projectSlug, modalItem) : null;
  const modalThumbUrl = modalItem ? resolveItemThumbUrl(projectSlug, modalItem) : null;
  const modalPrompt = modalItem?.prompt ?? modalItem?.generation?.prompt ?? null;
  const showDropHighlight = osDragOver || hostDragActive;

  const contextTarget: MediaContextTarget | null = contextMenu
    ? {
        id: contextMenu.item.id,
        name: contextMenu.item.name,
        source: 'library',
        relPath: contextMenu.item.relPath,
        absPath: contextMenu.item.absPath,
        libraryDisplayPath: contextMenu.item.relPath,
        libraryItemId: contextMenu.item.id,
      }
    : null;

  return (
    <section
      aria-label="Library"
      data-testid="library-view"
      data-agent-id="library"
      className={className ? `vs-library-view ${className}` : 'vs-library-view'}
      onDragEnter={handleOsDragEnter}
      onDragOver={handleOsDragOver}
      onDragLeave={handleOsDragLeave}
      onDrop={handleOsDrop}
    >
      {loading && <div className="vs-loading-hairline" aria-hidden="true" />}

      {/* Grid Header: Sentence-case Filter Chips + Add files + Search */}
      <header className="vs-library-header" data-agent-id="library-header">
        <div className="vs-library-chips" role="tablist" aria-label="Filter library by kind">
          {visibleChips.map((chip) => {
            const count = countsByKind[chip.id];
            const active = effectiveKind === chip.id;
            return (
              <button
                key={chip.id}
                type="button"
                role="tab"
                aria-selected={active}
                data-filter-kind={chip.id}
                className={`vs-library-chip${active ? ' is-active' : ''}`}
                onClick={() => setActiveKind(chip.id)}
              >
                <span>{chip.label}</span>
                <span className="vs-library-chip-count">{count}</span>
              </button>
            );
          })}
        </div>

        <div className="vs-library-header-right">
          {onAddFiles && (
            <>
              <input
                ref={fileInputRef}
                type="file"
                multiple
                accept="video/*,image/*,audio/*"
                aria-label="Choose media files to import"
                aria-hidden="true"
                tabIndex={-1}
                style={{ display: 'none' }}
                onChange={(e) => {
                  const files = e.target.files;
                  if (files && files.length > 0) {
                    void onAddFiles(files);
                  }
                  e.target.value = '';
                }}
              />
              <button
                type="button"
                className="vs-btn"
                data-testid="library-add-files-btn"
                onClick={() => fileInputRef.current?.click()}
              >
                <IconPlus size={14} stroke={1.75} />
                <span>Add files</span>
              </button>
            </>
          )}

          <div className="vs-library-search-wrap">
            <span className="vs-library-search-icon" aria-hidden="true">
              <IconSearch size={14} stroke={1.75} />
            </span>
            <input
              type="text"
              aria-label="Search library"
              placeholder="Search name, prompt, or path"
              className="vs-library-search-input"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
            />
            {searchQuery && (
              <button
                type="button"
                className="vs-library-search-clear"
                aria-label="Clear search"
                onClick={() => setSearchQuery('')}
              >
                <IconX size={13} stroke={1.75} />
              </button>
            )}
          </div>
        </div>
      </header>

      {/* Renders Filter Bar (Project & Destination) */}
      {effectiveKind === 'render' && (
        <div
          className="vs-library-renders-bar"
          data-testid="library-renders-bar"
          data-agent-id="library-renders-filters"
        >
          <div className="vs-library-renders-filters">
            <label className="vs-library-render-filter-field">
              <span>Project</span>
              <select
                className="vs-select"
                aria-label="Filter renders by project"
                value={renderProjectFilter}
                onChange={(e) => setRenderProjectFilter(e.target.value)}
              >
                <option value="all">All projects</option>
                {renderProjectChoices.map((opt) => (
                  <option key={opt.slug} value={opt.slug}>
                    {opt.title}
                  </option>
                ))}
              </select>
            </label>

            <label className="vs-library-render-filter-field">
              <span>Destination</span>
              <select
                className="vs-select"
                aria-label="Filter renders by destination"
                value={renderDestinationFilter}
                onChange={(e) => setRenderDestinationFilter(e.target.value)}
              >
                <option value="all">All destinations</option>
                {renderDestinationChoices.map((opt) => (
                  <option key={opt.id} value={opt.id}>
                    {opt.name}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <span className="vs-muted-xs">
            Newest first · <span className="vs-mono">{visibleItems.length}</span>
          </span>
        </div>
      )}

      {/* Per-file Import Progress, Error & SHA-256 Duplicate Strip */}
      {importFeedbackItems && importFeedbackItems.length > 0 && (
        <div className="vs-library-import-strip" data-testid="library-import-strip" role="status">
          {importFeedbackItems.map((entry) => {
            const dotClass =
              entry.status === 'error'
                ? 'vs-status-dot-err'
                : entry.status === 'uploading'
                  ? 'vs-status-dot-warn'
                  : entry.status === 'duplicate'
                    ? 'vs-status-dot-muted vs-library-import-dot-muted'
                    : 'vs-status-dot-ok';
            const refusal =
              entry.status === 'error'
                ? formatImportRefusal(entry.filename, entry.message)
                : null;

            return (
              <div
                key={entry.id}
                className={`vs-library-import-row${entry.status === 'error' ? ' is-error' : ''}`}
                data-import-status={entry.status}
              >
                <div className="vs-library-import-main">
                  <span className={`vs-status-dot ${dotClass}`} aria-hidden="true" />

                  {entry.status === 'error' && refusal ? (
                    <div className="vs-library-import-error-body">
                      <span
                        className="vs-library-import-error-msg"
                        data-testid="library-import-error-sentence"
                        title={entry.filename}
                      >
                        {refusal.sentence}
                      </span>
                      {refusal.details && (
                        <details
                          className="vs-library-import-details"
                          data-testid="library-import-error-details"
                        >
                          <summary>Details</summary>
                          <pre className="vs-library-import-details-pre">{refusal.details}</pre>
                        </details>
                      )}
                    </div>
                  ) : (
                    <>
                      <span className="vs-library-import-name" title={entry.filename}>
                        {entry.filename}
                      </span>

                      {entry.status === 'uploading' && (
                        <>
                          <div className="vs-library-import-bar" aria-hidden="true">
                            <div
                              className="vs-library-import-bar-fill"
                              style={{ width: `${Math.max(8, Math.min(100, entry.progressPct))}%` }}
                            />
                          </div>
                          <span className="vs-mono vs-muted-xs">
                            {Math.round(entry.progressPct)}%
                          </span>
                        </>
                      )}

                      {entry.status === 'duplicate' && (
                        <>
                          <span className="vs-muted-xs">
                            {entry.message || 'Already in Library'}
                          </span>
                          {entry.existingAssetId && (
                            <button
                              type="button"
                              className="vs-btn vs-btn-sm"
                              onClick={() => handleShowDuplicateItem(entry.existingAssetId!)}
                            >
                              Show item
                            </button>
                          )}
                        </>
                      )}

                      {entry.status === 'done' && (
                        <span className="vs-muted-xs">{entry.message || 'Imported'}</span>
                      )}
                    </>
                  )}
                </div>

                {onDismissImportFeedback && (
                  <button
                    type="button"
                    className="vs-btn vs-btn-ghost vs-btn-icon"
                    aria-label={`Dismiss ${entry.filename}`}
                    onClick={() => onDismissImportFeedback(entry.id)}
                  >
                    <IconX size={13} stroke={1.75} />
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Scrollable Body */}
      <div
        ref={bodyRef}
        className="vs-library-body"
        style={{ position: 'relative' }}
        onScroll={(e) => onScrollTopChange?.(e.currentTarget.scrollTop)}
      >
        {/* OS / Host Drag-and-Drop Overlay (scoped inside body so header + import strip stay visible) */}
        {showDropHighlight && (
          <div className="vs-library-drop-overlay" data-testid="library-drop-overlay">
            <IconUpload size={22} stroke={1.75} />
            <span style={{ fontSize: 13, fontWeight: 500 }}>Drop files to add to Library</span>
            <span className="vs-muted-xs">Video, images, and audio are imported into this project.</span>
          </div>
        )}
        {error ? (
          <div className="vs-library-error" role="alert">
            <div className="vs-library-error-row">
              <p className="vs-library-error-msg">Could not load library items.</p>
              {onRetry && (
                <button type="button" className="vs-btn" onClick={onRetry}>
                  Try again
                </button>
              )}
            </div>
            <details className="vs-error-details">
              <summary>Details</summary>
              <pre>{error}</pre>
            </details>
          </div>
        ) : loading && items.length === 0 ? (
          <div className="vs-library-grid" aria-label="Loading library">
            {[0, 1, 2, 3, 4, 5].map((idx) => (
              <div key={idx} className="vs-library-tile">
                <div className="vs-library-skeleton-thumb" />
                <div className="vs-library-tile-info">
                  <div className="vs-library-skeleton-line" />
                  <div className="vs-library-skeleton-line is-short" />
                </div>
              </div>
            ))}
          </div>
        ) : visibleItems.length === 0 ? (
          <div className="vs-library-empty" data-testid="library-empty-state">
            <span>{emptyMessage}</span>
          </div>
        ) : (
          <div
            ref={gridRef}
            role="listbox"
            aria-label={effectiveKind === 'render' ? 'Project renders' : 'Project media library'}
            aria-multiselectable="true"
            data-agent-id="library-grid"
            tabIndex={0}
            className={effectiveKind === 'render' ? 'vs-library-render-grid' : 'vs-library-grid'}
            onKeyDown={handleGridKeyDown}
          >
            {visibleItems.map((item) => (
              <LibraryTile
                key={`${item.projectSlug || projectSlug}-${item.id}`}
                projectSlug={item.projectSlug || projectSlug}
                item={item}
                isRenderTile={effectiveKind === 'render'}
                selected={selectedSet.has(item.id)}
                isPlaying={playingItemId === item.id}
                thumbFailed={Boolean(failedThumbIds[item.id])}
                onThumbError={handleThumbError}
                onClick={handleTileClick}
                onDoubleClick={handleTileDoubleClick}
                onToggleInlinePlay={handleToggleInlinePlay}
                onStopInlinePlay={stopInlinePlayback}
                onDragStart={handleTileDragStart}
                onDragEnd={onDragEndItem}
                onOpenContextMenu={handleOpenContextMenu}
              />
            ))}
          </div>
        )}
      </div>

      {/* Shared Non-Destructive Media Context Menu */}
      <MediaContextMenu
        open={Boolean(contextMenu && contextTarget)}
        clientX={contextMenu?.x ?? 0}
        clientY={contextMenu?.y ?? 0}
        target={contextTarget}
        onClose={() => setContextMenu(null)}
        onUseOnTimeline={
          onUseOnTimeline && contextMenu
            ? () => {
                onUseOnTimeline(contextMenu.item);
                setContextMenu(null);
              }
            : undefined
        }
        onNotify={onNotify}
      />

      {/* Large Preview Modal / Overlay (Enter or double-click, Esc closes) */}
      {modalItem && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={`Preview ${modalItem.name}`}
          data-testid="library-preview-modal"
          data-agent-id="library-preview-modal"
          className="vs-library-modal-backdrop"
          onClick={(e) => {
            if (e.target === e.currentTarget) setModalItem(null);
          }}
        >
          <div className="vs-library-modal">
            <header className="vs-library-modal-header">
              <div className="vs-library-modal-title-group">
                <h2 className="vs-library-modal-title">{modalItem.name}</h2>
                <span className="vs-library-modal-sub">{formatLibraryItemMeta(modalItem)}</span>
              </div>
              <button
                type="button"
                className="vs-btn vs-btn-ghost vs-btn-icon"
                aria-label="Close preview"
                onClick={() => setModalItem(null)}
              >
                <IconX size={15} stroke={1.75} />
              </button>
            </header>

            <div className="vs-library-modal-stage">
              {isItemVideoPreviewable(modalItem) && modalStreamUrl ? (
                <video
                  src={modalStreamUrl}
                  poster={modalThumbUrl ?? undefined}
                  controls
                  autoPlay
                  className="vs-library-modal-media"
                />
              ) : isItemAudioPreviewable(modalItem) && modalStreamUrl ? (
                <div className="vs-library-modal-audio">
                  <div className="vs-library-modal-audio-wave">
                    <div className="vs-library-waveform" aria-hidden="true">
                      {sampleWaveformBars(modalItem.waveformPeaks, modalItem.id, 48).map(
                        (height, idx) => (
                          <span
                            key={idx}
                            className="vs-library-waveform-bar is-played"
                            style={{ height: `${Math.round(height * 100)}%` }}
                          />
                        ),
                      )}
                    </div>
                  </div>
                  <audio src={modalStreamUrl} controls autoPlay style={{ width: '100%' }} />
                </div>
              ) : modalThumbUrl && !failedThumbIds[modalItem.id] ? (
                <img
                  src={modalThumbUrl}
                  alt={modalItem.name}
                  className="vs-library-modal-media"
                />
              ) : (
                <span className="vs-library-fallback-icon" aria-hidden="true">
                  {renderKindIcon(modalItem.kind, 32)}
                </span>
              )}
            </div>

            <footer className="vs-library-modal-footer">
              <div className="vs-library-modal-meta-row">
                <span className="vs-library-modal-path" title={modalItem.relPath}>
                  {modalItem.relPath}
                </span>
              </div>

              {modalPrompt && <p className="vs-library-modal-prompt">{modalPrompt}</p>}

              {modalItem.usages.length > 0 && (
                <div className="vs-library-usages">
                  <span className="vs-library-usages-label">Used in timeline</span>
                  <div className="vs-library-usage-list">
                    {modalItem.usages.map((usage: LibraryItemUsage) => (
                      <button
                        key={`${usage.clipId}-${usage.startSec}`}
                        type="button"
                        className="vs-library-usage-btn"
                        onClick={() => {
                          onJumpToClip(usage.clipId, usage.startSec);
                          setModalItem(null);
                        }}
                      >
                        <span>{usage.clipName}</span>
                        <span className="vs-library-usage-time">
                          {formatLibraryDuration(usage.startSec)}
                        </span>
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </footer>
          </div>
        </div>
      )}
    </section>
  );
};

export default LibraryView;
