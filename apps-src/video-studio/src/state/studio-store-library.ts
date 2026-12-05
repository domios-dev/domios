import { API_ROUTES, type LintIssue } from '../shared/api-contract';
import { type MediaAsset, type StudioConfig } from '../shared/schema';
import { type GenerationEngineManifest } from '../features/generation/generation-adapter';
import type {
  LibraryDragPayload,
  LibraryFilterKind,
  LibraryViewItem,
} from '../features/library/LibraryView';
import type { SettingsSectionId } from '../features/settings/SettingsView';
import { roundTime } from '../shared/timeline-ops';

import {
  enrichLibraryItems,
  buildFallbackLibraryItems,
  makeId,
} from './studio-store-helpers';
import type {
  ViewportMode,
  InspectorTab,
  ImportFeedbackItem,
  HostDragOverlayState,
} from './studio-store-helpers';
import type { StudioStoreState } from './studio-store-types';
import type { StudioStoreContext } from './studio-store-context';

export function createLibraryActions(
  { set, get }: StudioStoreContext,
): Pick<StudioStoreState,
  | 'setViewportMode'
  | 'toggleLibraryView'
  | 'setSettingsOpen'
  | 'loadStudioEnginesAndConfig'
  | 'loadProjectLint'
  | 'loadLibrary'
  | 'setSelectedLibraryItemIds'
  | 'setLibraryFilterKind'
  | 'setLibrarySearchQuery'
  | 'setLibraryScrollTop'
  | 'setDraggingLibraryItem'
  | 'setHostDragState'
  | 'dismissImportFeedback'
  | 'loadRenders'
  | 'openInLibrary'
  | 'askAgentUseOnTimeline'
  | 'uploadMediaFilesWithFeedback'
  | 'importInboxFilesWithFeedback'
> {
  return {
    setViewportMode(mode: ViewportMode) {
      set({ viewportMode: mode });
      if (mode === 'library') {
        void get().loadLibrary();
      }
    },

    toggleLibraryView() {
      const next: ViewportMode = get().viewportMode === 'library' ? 'preview' : 'library';
      get().setViewportMode(next);
    },

    setSettingsOpen(open: boolean, section?: SettingsSectionId) {
      const wasOpen = get().settingsOpen;
      set((s) => ({
        settingsOpen: open,
        settingsInitialSection: section ?? s.settingsInitialSection,
      }));
      if (wasOpen && !open && get().backendConnected) {
        void get().loadStudioEnginesAndConfig();
      }
    },

    async loadStudioEnginesAndConfig() {
      try {
        const [engRes, cfgRes] = await Promise.all([
          fetch(API_ROUTES.engines()).catch(() => null),
          fetch(API_ROUTES.config()).catch(() => null),
        ]);
        const patch: Partial<StudioStoreState> = {};
        if (engRes && engRes.ok) {
          const engData = (await engRes.json()) as { engines?: GenerationEngineManifest[] };
          if (Array.isArray(engData.engines)) {
            patch.engines = engData.engines;
          }
        }
        if (cfgRes && cfgRes.ok) {
          const cfgData = (await cfgRes.json()) as { config?: StudioConfig };
          if (cfgData.config) {
            patch.studioConfig = cfgData.config;
          }
        }
        if (Object.keys(patch).length > 0) {
          set(patch);
        }
      } catch {
        // ignore offline engine/config fetch
      }
    },

    async loadProjectLint(slug?: string) {
      const targetSlug = slug ?? get().activeProject?.metadata.slug;
      if (!targetSlug || !get().backendConnected) return;
      try {
        const res = await fetch(API_ROUTES.projectLint(targetSlug));
        if (!res.ok) return;
        const data = (await res.json()) as { issues?: LintIssue[] };
        if (get().activeProject?.metadata.slug !== targetSlug) return;
        if (Array.isArray(data.issues)) {
          set({ lintIssues: data.issues });
        }
      } catch {
        // ignore lint fetch errors
      }
    },

    async loadLibrary(slug?: string) {
      const targetSlug = slug ?? get().activeProject?.metadata.slug;
      if (!targetSlug) {
        set({ libraryItems: [], libraryLoading: false, libraryError: null });
        return;
      }

      if (!get().backendConnected) {
        const proj = get().activeProject;
        set({
          libraryItems: proj ? buildFallbackLibraryItems(proj, get().mediaWaveforms) : [],
          libraryLoading: false,
          libraryError: null,
        });
        return;
      }

      set({ libraryLoading: true, libraryError: null });
      try {
        const res = await fetch(API_ROUTES.projectLibrary(targetSlug));
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = (await res.json()) as { items?: LibraryViewItem[] };
        if (get().activeProject?.metadata.slug !== targetSlug) return;
        const rawItems = Array.isArray(data.items) ? data.items : [];
        const enriched = enrichLibraryItems(
          rawItems,
          get().activeProject,
          get().mediaWaveforms,
        );
        set({
          libraryItems: enriched,
          libraryLoading: false,
          libraryError: null,
        });
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        const proj = get().activeProject;
        if (proj && proj.metadata.slug === targetSlug) {
          set({
            libraryItems: buildFallbackLibraryItems(proj, get().mediaWaveforms),
            libraryLoading: false,
            libraryError: null,
          });
        } else {
          set({ libraryLoading: false, libraryError: detail });
        }
      }
    },

    setSelectedLibraryItemIds(ids: string[]) {
      set((s) => ({
        selectedLibraryItemIds: ids,
        ...(ids.length > 0
          ? {
              selectedClipId: null,
              selectedBlendRegionId: null,
              selectedEffectRegionId: null,
              inspectorOpen: true,
              inspectorTab: 'clip' as InspectorTab,
            }
          : {}),
        ...(ids.length === 0 ? { inspectorTab: s.inspectorTab } : {}),
      }));
    },

    setLibraryFilterKind(kind: LibraryFilterKind) {
      set({ libraryFilterKind: kind });
    },

    setLibrarySearchQuery(query: string) {
      set({ librarySearchQuery: query });
    },

    setLibraryScrollTop(scrollTop: number) {
      set({ libraryScrollTop: scrollTop });
    },

    setDraggingLibraryItem(item: LibraryDragPayload | null) {
      set({ draggingLibraryItem: item });
    },

    setHostDragState(hostDragState: HostDragOverlayState | null) {
      set({ hostDragState });
    },

    dismissImportFeedback(id?: string) {
      if (!id) {
        set({ importFeedbackItems: [] });
      } else {
        set((s) => ({
          importFeedbackItems: s.importFeedbackItems.filter((item) => item.id !== id),
        }));
      }
    },

    async loadRenders(opts?: { project?: string; destination?: string }) {
      if (!get().backendConnected) {
        const localRenders = get().libraryItems.filter(
          (i) => i.kind === 'render' && i.renderCategory !== 'preview',
        );
        set({ libraryRenders: localRenders, libraryRendersLoading: false });
        return;
      }
      set({ libraryRendersLoading: true });
      try {
        const res = await fetch(API_ROUTES.renders(opts));
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = (await res.json()) as { renders?: LibraryViewItem[]; items?: LibraryViewItem[] };
        const rawList = Array.isArray(data.renders)
          ? data.renders
          : Array.isArray(data.items)
            ? data.items
            : [];
        set({ libraryRenders: rawList, libraryRendersLoading: false });
      } catch {
        set({ libraryRendersLoading: false });
      }
    },

    openInLibrary(itemId: string) {
      set({
        viewportMode: 'library',
        libraryFilterKind: 'all',
        librarySearchQuery: '',
        selectedLibraryItemIds: [itemId],
        selectedClipId: null,
        selectedBlendRegionId: null,
        selectedEffectRegionId: null,
        inspectorOpen: true,
        inspectorTab: 'clip',
      });
    },

    askAgentUseOnTimeline(item: { id: string; name: string; relPath?: string | null }) {
      const state = get();
      const tIn = roundTime(state.playheadSec);
      const prefill = `Place ${item.name} on timeline: `;
      state.pause();
      set({
        viewportMode: 'preview',
        commentDraft: {
          tIn,
          tOut: tIn,
          trackId: null,
          clipId: null,
          rect: null,
          isPoint: false,
          anchorClient: null,
          selectionClientRect: null,
          initialText: prefill,
          composerOpen: true,
        },
      });
    },

    async uploadMediaFilesWithFeedback(
      files: FileList | File[],
      placeOnTimeline?: { trackId: string; startSec: number },
    ) {
      const fileArr = Array.from(files ?? []);
      const project = get().activeProject;
      if (!project || fileArr.length === 0) return [];
      const slug = project.metadata.slug;
      const importedAssets: MediaAsset[] = [];

      const updateFeedback = (id: string, patch: Partial<ImportFeedbackItem>) => {
        set((s) => ({
          importFeedbackItems: s.importFeedbackItems.map((it) =>
            it.id === id ? { ...it, ...patch } : it,
          ),
        }));
      };

      const uploadOne = (file: File, feedbackId: string) =>
        new Promise<{
          ok: boolean;
          duplicate?: boolean;
          asset?: MediaAsset;
          existingAsset?: MediaAsset;
          error?: string;
        }>((resolve) => {
          const url = API_ROUTES.mediaUpload(slug);
          const form = new FormData();
          form.append('file', file, file.name);
          form.append('name', file.name);

          if (typeof XMLHttpRequest !== 'undefined') {
            const xhr = new XMLHttpRequest();
            xhr.open('POST', url, true);
            xhr.setRequestHeader('x-studio-actor', 'owner');
            xhr.upload.onprogress = (ev) => {
              if (ev.lengthComputable && ev.total > 0) {
                const pct = Math.max(5, Math.min(95, Math.round((ev.loaded / ev.total) * 100)));
                updateFeedback(feedbackId, { progressPct: pct });
              }
            };
            xhr.onload = () => {
              try {
                const json = JSON.parse(xhr.responseText || '{}') as {
                  ok?: boolean;
                  duplicate?: boolean;
                  asset?: MediaAsset;
                  existingAsset?: MediaAsset;
                  error?: string;
                  message?: string;
                };
                if (xhr.status >= 200 && xhr.status < 300 && json.asset) {
                  resolve({
                    ok: true,
                    duplicate: Boolean(json.duplicate),
                    asset: json.asset,
                    existingAsset: json.existingAsset ?? json.asset,
                  });
                } else {
                  resolve({
                    ok: false,
                    error: json.error || json.message || `Could not upload ${file.name}.`,
                  });
                }
              } catch {
                resolve({ ok: false, error: `Could not upload ${file.name}.` });
              }
            };
            xhr.onerror = () => resolve({ ok: false, error: `Network error uploading ${file.name}.` });
            xhr.send(form);
            return;
          }

          void fetch(url, { method: 'POST', body: form })
            .then(async (res) => {
              const json = (await res.json().catch(() => ({}))) as {
                duplicate?: boolean;
                asset?: MediaAsset;
                existingAsset?: MediaAsset;
                error?: string;
                message?: string;
              };
              if (res.ok && json.asset) {
                resolve({
                  ok: true,
                  duplicate: Boolean(json.duplicate),
                  asset: json.asset,
                  existingAsset: json.existingAsset ?? json.asset,
                });
              } else {
                resolve({
                  ok: false,
                  error: json.error || json.message || `Could not upload ${file.name}.`,
                });
              }
            })
            .catch(() => resolve({ ok: false, error: `Network error uploading ${file.name}.` }));
        });

      const initialEntries: ImportFeedbackItem[] = fileArr.map((f) => ({
        id: makeId('imp'),
        filename: f.name,
        progressPct: 10,
        status: 'uploading',
      }));
      set((s) => ({
        importFeedbackItems: [...initialEntries, ...s.importFeedbackItems].slice(0, 12),
      }));

      let curStart = placeOnTimeline?.startSec ?? 0;

      for (let i = 0; i < fileArr.length; i += 1) {
        const file = fileArr[i];
        const fb = initialEntries[i];
        const res = await uploadOne(file, fb.id);
        if (!res.ok || !res.asset) {
          updateFeedback(fb.id, {
            progressPct: 100,
            status: 'error',
            message: res.error || `Could not upload ${file.name}.`,
          });
          continue;
        }
        importedAssets.push(res.asset);
        if (res.duplicate) {
          updateFeedback(fb.id, {
            progressPct: 100,
            status: 'duplicate',
            message: 'Already in Library',
            existingAssetId: res.existingAsset?.id ?? res.asset.id,
            assetId: res.asset.id,
          });
        } else {
          updateFeedback(fb.id, {
            progressPct: 100,
            status: 'done',
            message: 'Added to Library',
            assetId: res.asset.id,
          });
        }

        if (placeOnTimeline) {
          const asset = res.asset;
          const payload: LibraryDragPayload = {
            id: asset.id,
            kind: asset.kind === 'html_scene' ? 'scene' : asset.kind,
            name: asset.name,
            relPath: asset.relPath,
            durationSec: asset.durationSec,
            width: asset.width,
            height: asset.height,
            sceneId: asset.sceneId,
            mimeType: asset.mimeType,
          };
          const placed = await get().dropLibraryItemToTimeline(payload, {
            trackId: placeOnTimeline.trackId,
            startSec: curStart,
          });
          if (placed) {
            curStart = roundTime(curStart + placed.durationSec);
            get().commentBridgeDispatch?.sendAction('media_imported_to_timeline', {
              projectSlug: slug,
              mediaId: asset.id,
              clipId: placed.id,
              trackId: placed.trackId,
              startSec: placed.startSec,
            });
          }
        }
      }

      if (importedAssets.length > 0) {
        await get().refreshActiveProjectSilently(slug);
        await get().loadLibrary(slug);
      }
      return importedAssets;
    },

    async importInboxFilesWithFeedback(
      paths: string[],
      placeOnTimeline?: { trackId: string; startSec: number },
    ) {
      const project = get().activeProject;
      if (!project || paths.length === 0) return [];
      const slug = project.metadata.slug;
      const importedAssets: MediaAsset[] = [];

      const initialEntries: ImportFeedbackItem[] = paths.map((p) => ({
        id: makeId('inbox'),
        filename: p.split(/[\\/]/).pop() || p,
        progressPct: 25,
        status: 'uploading',
      }));
      set((s) => ({
        importFeedbackItems: [...initialEntries, ...s.importFeedbackItems].slice(0, 12),
      }));

      const updateFeedback = (id: string, patch: Partial<ImportFeedbackItem>) => {
        set((s) => ({
          importFeedbackItems: s.importFeedbackItems.map((it) =>
            it.id === id ? { ...it, ...patch } : it,
          ),
        }));
      };

      try {
        const res = await fetch(API_ROUTES.mediaImportInbox(slug), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            paths,
            actor: { kind: 'owner', name: 'Owner' },
          }),
        });
        const data = (await res.json().catch(() => ({}))) as {
          results?: Array<{
            path?: string;
            ok?: boolean;
            duplicate?: boolean;
            asset?: MediaAsset;
            existingAsset?: MediaAsset;
            error?: string;
          }>;
          asset?: MediaAsset;
          existingAsset?: MediaAsset;
          duplicate?: boolean;
          error?: string;
        };

        if (!res.ok && !Array.isArray(data.results)) {
          for (const fb of initialEntries) {
            updateFeedback(fb.id, {
              progressPct: 100,
              status: 'error',
              message: data.error || `Could not import ${fb.filename}.`,
            });
          }
          return [];
        }

        const results = Array.isArray(data.results)
          ? data.results
          : data.asset
            ? [{ path: paths[0], ok: true, duplicate: data.duplicate, asset: data.asset, existingAsset: data.existingAsset }]
            : [];

        let curStart = placeOnTimeline?.startSec ?? 0;

        for (let i = 0; i < initialEntries.length; i += 1) {
          const fb = initialEntries[i];
          const itemRes = results[i];
          if (!itemRes || itemRes.ok === false || !itemRes.asset) {
            updateFeedback(fb.id, {
              progressPct: 100,
              status: 'error',
              message: itemRes?.error || `Could not import ${fb.filename}.`,
            });
            continue;
          }
          importedAssets.push(itemRes.asset);
          if (itemRes.duplicate) {
            updateFeedback(fb.id, {
              progressPct: 100,
              status: 'duplicate',
              message: 'Already in Library',
              existingAssetId: itemRes.existingAsset?.id ?? itemRes.asset.id,
              assetId: itemRes.asset.id,
            });
          } else {
            updateFeedback(fb.id, {
              progressPct: 100,
              status: 'done',
              message: 'Added to Library',
              assetId: itemRes.asset.id,
            });
          }

          if (placeOnTimeline) {
            const asset = itemRes.asset;
            const payload: LibraryDragPayload = {
              id: asset.id,
              kind: asset.kind === 'html_scene' ? 'scene' : asset.kind,
              name: asset.name,
              relPath: asset.relPath,
              durationSec: asset.durationSec,
              width: asset.width,
              height: asset.height,
              sceneId: asset.sceneId,
              mimeType: asset.mimeType,
            };
            const placed = await get().dropLibraryItemToTimeline(payload, {
              trackId: placeOnTimeline.trackId,
              startSec: curStart,
            });
            if (placed) {
              curStart = roundTime(curStart + placed.durationSec);
              get().commentBridgeDispatch?.sendAction('media_imported_to_timeline', {
                projectSlug: slug,
                mediaId: asset.id,
                clipId: placed.id,
                trackId: placed.trackId,
                startSec: placed.startSec,
              });
            }
          }
        }
      } catch {
        for (const fb of initialEntries) {
          updateFeedback(fb.id, {
            progressPct: 100,
            status: 'error',
            message: `Could not import ${fb.filename}.`,
          });
        }
      }

      if (importedAssets.length > 0) {
        await get().refreshActiveProjectSilently(slug);
        await get().loadLibrary(slug);
      }
      return importedAssets;
    },

  };
}
