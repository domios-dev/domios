import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  IconChevronRight,
  IconLayoutList,
  IconMusic,
  IconPlayerPlay,
  IconPlayerStop,
  IconRepeat,
  IconUpload,
  IconWaveSine,
  IconX,
} from '@tabler/icons-react';
import { create } from 'zustand';
import { uploadSampleFile } from '../../app/api';
import {
  hasDomiosOnDrag,
  hasDomiosOnFiles,
  subscribeDomiosDrag,
  subscribeDomiosFiles,
  subscribeDomiosFilesProgress,
  type DomiosDragEvent,
  type DomiosFilesEvent,
  type DomiosFilesProgressEvent,
  type DomiosHostInboxFile,
  type DomiosHtml5File,
} from '../../app/domios';
import {
  formatChannels,
  formatLength,
  formatSampleRate,
  formatSeconds,
  laneHueIndex,
  laneHueVars,
  plural,
} from '../../app/format';
import { useSelection } from '../../app/selection';
import { dispatchTransportCommand, type PlayheadEventDetail } from '../../app/transport/transport-state';
import type { PanelProps, ProjectDoc, Sample, UiModule } from '../../shared/contract';

interface LibraryViewState {
  selectedSampleId: string | null;
  selectSample: (id: string | null) => void;
}

export const useLibraryView = create<LibraryViewState>((set) => ({
  selectedSampleId: null,
  selectSample: (selectedSampleId) => set({ selectedSampleId }),
}));

interface SampleRefusal {
  fileName?: string;
  reason: string;
  mime?: string;
  sizeBytes?: number;
  maxBytes?: number;
  ext?: string;
}

type UploadState =
  | { kind: 'idle' }
  | { kind: 'uploading'; fileName: string; current: number; total: number; percent: number }
  | { kind: 'refused'; items: SampleRefusal[] };

interface HostDragState {
  count: number;
  kinds: string[];
  unsupportedKinds: string[];
}

const NON_AUDIO_EXT_RE = /\.(txt|md|json|png|jpe?g|gif|webp|pdf|svg|html?|css|jsx?|tsx?|zip|tar|gz)$/i;
const SUPPORTED_AUDIO_EXTS = new Set([
  'wav',
  'wave',
  'mp3',
  'ogg',
  'oga',
  'flac',
  'm4a',
  'aac',
  'aif',
  'aiff',
  'opus',
  'webm',
]);
const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'] as const;

function normalizeExtension(raw: string): string {
  return raw.trim().replace(/^\.+/, '').toLowerCase();
}

function extractFileExtension(fileName: string): string {
  const dot = fileName.lastIndexOf('.');
  if (dot <= 0 || dot === fileName.length - 1) return '';
  return fileName.slice(dot + 1).toLowerCase();
}

function formatByteCap(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '';
  const gib = 1024 * 1024 * 1024;
  const mib = 1024 * 1024;
  if (bytes >= gib) {
    const val = bytes / gib;
    return `${Number.isInteger(val) ? val : val.toFixed(1)} GB`;
  }
  if (bytes >= mib) {
    const val = bytes / mib;
    return `${Number.isInteger(val) ? val : val.toFixed(1)} MB`;
  }
  return `${Math.round(bytes / 1024)} KB`;
}

function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return 'Unknown';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kib = 1024;
  const mib = 1024 * 1024;
  const gib = 1024 * 1024 * 1024;
  if (bytes >= gib) {
    const val = bytes / gib;
    return `${Number.isInteger(val) ? val : val.toFixed(1)} GB`;
  }
  if (bytes >= mib) {
    const val = bytes / mib;
    return `${Number.isInteger(val) ? val : val.toFixed(1)} MB`;
  }
  const val = bytes / kib;
  return `${Number.isInteger(val) ? val : val.toFixed(1)} KB`;
}

function formatDropRefusalReason(
  errorCode?: string,
  extra?: { maxBytes?: number; ext?: string; mime?: string },
): string {
  switch (errorCode) {
    case 'directory_not_allowed':
      return "folders aren't supported.";
    case 'drop_size_cap_exceeded': {
      const cap = extra?.maxBytes ? formatByteCap(extra.maxBytes) : '';
      return cap
        ? `exceeds the ${cap} size limit.`
        : 'exceeds the maximum size limit.';
    }
    case 'unsupported_format':
      return "this file type isn't supported.";
    case 'path_not_allowed':
      return "couldn't read from the app inbox.";
    case 'file_not_found':
      return 'file is no longer available in the app inbox.';
    default:
      return "this file type isn't supported.";
  }
}

function formatImportError(err: unknown, fileName?: string): string {
  const apiErr = err as { body?: { error?: string; message?: string }; message?: string } | null;
  const code = apiErr?.body && typeof apiErr.body === 'object' ? apiErr.body.error : undefined;
  if (code === 'path_not_allowed' || code === 'file_not_found' || code === 'directory_not_allowed' || code === 'drop_size_cap_exceeded') {
    return formatDropRefusalReason(code);
  }
  if (code === 'unsupported_format') {
    const ext = fileName ? extractFileExtension(fileName) : '';
    return formatDropRefusalReason('unsupported_format', ext ? { ext } : undefined);
  }
  const msg = typeof apiErr?.message === 'string' ? apiErr.message.trim() : '';
  if (msg && !msg.includes('\n') && !/^(?:Error|TypeError|SyntaxError):/i.test(msg) && !/failed \(\d{3}\)/i.test(msg)) {
    return msg;
  }
  return "couldn't import this sample.";
}

function checkDroppedMetaRefusal(entry: { name: string; size?: number; mime?: string }): string | null {
  if (typeof entry.size === 'number' && entry.size === 0) {
    return 'this file is empty.';
  }
  const mime = (entry.mime || '').toLowerCase().trim();
  if (
    mime &&
    !mime.startsWith('audio/') &&
    mime !== 'application/octet-stream' &&
    mime !== 'video/ogg' &&
    mime !== 'video/webm'
  ) {
    return "this file type isn't supported.";
  }
  const ext = extractFileExtension(entry.name);
  if (ext && !SUPPORTED_AUDIO_EXTS.has(ext) && (!mime || mime === 'application/octet-stream')) {
    return "this file type isn't supported.";
  }
  return null;
}

function formatRefusalHeadline(items: SampleRefusal[]): string {
  if (items.length === 1) {
    const item = items[0];
    const target = item.fileName || 'sample';
    return `Couldn't add ${target}: ${item.reason}`;
  }
  const names = items.map((i) => i.fileName).filter((n): n is string => Boolean(n));
  if (names.length > 0) {
    return `Couldn't add ${plural(items.length, 'file')}: ${names.join(', ')}.`;
  }
  return `Couldn't add ${plural(items.length, 'file')}: ${items[0]?.reason ?? "couldn't import these files."}`;
}

function formatRefusalMime(item: SampleRefusal): string {
  if (item.mime) return item.mime;
  if (item.ext) return `.${item.ext}`;
  return 'Unknown';
}

function formatRefusalSize(item: SampleRefusal): string {
  if (typeof item.sizeBytes === 'number' && Number.isFinite(item.sizeBytes)) {
    return formatByteSize(item.sizeBytes);
  }
  if (typeof item.maxBytes === 'number' && item.maxBytes > 0) {
    return `Over ${formatByteCap(item.maxBytes)}`;
  }
  return 'Unknown';
}

function isHostInboxEntry(entry: DomiosHostInboxFile | DomiosHtml5File): entry is DomiosHostInboxFile {
  return typeof (entry as DomiosHostInboxFile).path === 'string';
}

function formatMidiNote(midi: number): string {
  const name = NOTE_NAMES[((midi % 12) + 12) % 12];
  const octave = Math.floor(midi / 12) - 1;
  return `${name}${octave}`;
}

function formatEngineLabel(engine: string): string {
  switch (engine.toLowerCase()) {
    case 'fm':
      return 'FM';
    case 'additive':
      return 'Additive';
    case 'subtractive':
      return 'Subtractive';
    case 'wavetable':
      return 'Wavetable';
    case 'sampler':
      return 'Sampler';
    default:
      return engine.replace(/^./, (c) => c.toUpperCase());
  }
}

function readCssColor(el: HTMLElement | null, varName: string, fallback: string): string {
  if (typeof window === 'undefined' || typeof getComputedStyle !== 'function') return fallback;
  const fromEl = el ? getComputedStyle(el).getPropertyValue(varName).trim() : '';
  if (fromEl) return fromEl;
  const fromRoot = getComputedStyle(document.documentElement).getPropertyValue(varName).trim();
  return fromRoot || fallback;
}

function useThemeTick(): number {
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const bump = () => setTick((t) => t + 1);
    window.addEventListener('domios-theme-change', bump);
    let observer: MutationObserver | null = null;
    if (typeof MutationObserver !== 'undefined') {
      observer = new MutationObserver(bump);
      observer.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ['data-ct-theme', 'style', 'class'],
      });
    }
    return () => {
      window.removeEventListener('domios-theme-change', bump);
      observer?.disconnect();
    };
  }, []);
  return tick;
}

/** Resolve the lane hue index (0..7) of the lane that uses this sample, or null if unused. */
export function resolveSampleLaneHueIndex(doc: ProjectDoc, sample: Sample): number | null {
  const directClip = doc.clips.find(
    (c) => c.source.kind === 'sample' && c.source.sampleId === sample.id,
  );
  if (directClip) {
    return laneHueIndex(doc, directClip.laneId);
  }

  const sliceIds = new Set(sample.slices.map((s) => s.id));
  for (const ins of doc.instruments) {
    let matchesSample = ins.source?.sampleId === sample.id || ins.params.sample === sample.id;
    if (!matchesSample && sliceIds.size > 0) {
      for (const [k, val] of Object.entries(ins.params)) {
        if (k === 'map' && val && typeof val === 'object' && !Array.isArray(val)) {
          for (const entry of Object.values(val as Record<string, unknown>)) {
            if (
              entry &&
              typeof entry === 'object' &&
              'slice' in entry &&
              typeof (entry as { slice: unknown }).slice === 'string' &&
              sliceIds.has((entry as { slice: string }).slice)
            ) {
              matchesSample = true;
              break;
            }
          }
        } else if (k.startsWith('map.')) {
          if (typeof val === 'string' && sliceIds.has(val)) {
            matchesSample = true;
          } else if (
            val &&
            typeof val === 'object' &&
            !Array.isArray(val) &&
            'slice' in val &&
            typeof (val as unknown as { slice: unknown }).slice === 'string' &&
            sliceIds.has((val as unknown as { slice: string }).slice)
          ) {
            matchesSample = true;
          }
        }
        if (matchesSample) break;
      }
    }
    if (matchesSample) {
      const lane = doc.lanes.find((l) => l.instrumentId === ins.id);
      if (lane) return laneHueIndex(doc, lane.id);
    }
  }

  return null;
}

function checkClientRefusal(file: File): string | null {
  if (typeof file.size === 'number' && file.size === 0) {
    return 'this file is empty.';
  }
  const mime = (file.type || '').toLowerCase();
  if (
    mime &&
    !mime.startsWith('audio/') &&
    mime !== 'application/octet-stream' &&
    mime !== 'video/ogg' &&
    mime !== 'video/webm'
  ) {
    return "this file type isn't supported.";
  }
  if (!mime && NON_AUDIO_EXT_RE.test(file.name)) {
    return "this file type isn't supported.";
  }
  return null;
}

interface SharedListRowProps {
  agentId: string;
  label: string;
  meta: string;
  ariaLabel: string;
  selected: boolean;
  changed: boolean;
  onClick: () => void;
}

function SharedListRow({
  agentId,
  label,
  meta,
  ariaLabel,
  selected,
  changed,
  onClick,
}: SharedListRowProps) {
  return (
    <button
      type="button"
      data-agent-id={agentId}
      data-aus-changed={changed ? 'true' : undefined}
      data-selected={selected ? 'true' : undefined}
      aria-label={ariaLabel}
      aria-pressed={selected}
      className="flex w-full items-center justify-between gap-2 rounded px-2 py-1.5 text-left text-xs transition-colors hover:bg-[var(--ct-bg-hover)] focus-visible:outline-2 focus-visible:outline-[var(--ct-accent)] focus-visible:outline-offset-[-1px]"
      style={{
        background: selected ? 'var(--ct-bg-selected)' : undefined,
        color: 'var(--ct-fg)',
        boxShadow: selected ? 'inset 2px 0 0 var(--ct-accent)' : undefined,
      }}
      onClick={onClick}
    >
      <span className="truncate font-medium" data-agent-id={agentId.startsWith('sample:') ? `media:${agentId.slice(7)}` : undefined}>{label}</span>
      <span
        className="ml-2 shrink-0 font-mono text-[11px] tabular-nums"
        style={{ color: 'var(--ct-muted-fg)' }}
      >
        {meta}
      </span>
    </button>
  );
}

export function LibraryPanel({ slug, doc, changedIds, api }: PanelProps) {
  const selectedSampleId = useLibraryView((s) => s.selectedSampleId);
  const selectSample = useLibraryView((s) => s.selectSample);
  const selection = useSelection((s) => s.selection);
  const setSelection = useSelection((s) => s.set);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const dragDepthRef = useRef(0);
  const slugRef = useRef(slug);
  slugRef.current = slug;
  const apiRef = useRef(api);
  apiRef.current = api;

  const [dragging, setDragging] = useState(false);
  const [hostDrag, setHostDrag] = useState<HostDragState | null>(null);
  const [uploadState, setUploadState] = useState<UploadState>({ kind: 'idle' });

  const uploading = uploadState.kind === 'uploading';
  useLayoutEffect(() => {
    const choose = () => fileInputRef.current?.click();
    window.addEventListener('aus:choose-sample', choose);
    return () => window.removeEventListener('aus:choose-sample', choose);
  }, []);

  const handleFiles = async (files: FileList | File[] | null) => {
    if (!files || files.length === 0) return;
    const list = Array.from(files);
    const total = list.length;

    for (const file of list) {
      const refusal = checkClientRefusal(file);
      if (refusal) {
        setUploadState({
          kind: 'refused',
          items: [
            {
              fileName: file.name,
              reason: refusal,
              mime: file.type || undefined,
              sizeBytes: file.size,
              ext: extractFileExtension(file.name) || undefined,
            },
          ],
        });
        return;
      }
    }

    let lastId: string | null = null;
    let currentFile: File | undefined = list[0];
    try {
      for (let i = 0; i < total; i += 1) {
        const file = list[i];
        currentFile = file;
        setUploadState({
          kind: 'uploading',
          fileName: file.name,
          current: i + 1,
          total,
          percent: Math.round(((i + 0.35) / total) * 100),
        });
        const res = await uploadSampleFile(slugRef.current, file);
        if (res?.sample?.id) lastId = res.sample.id;
        setUploadState({
          kind: 'uploading',
          fileName: file.name,
          current: i + 1,
          total,
          percent: Math.round(((i + 1) / total) * 100),
        });
      }
      setUploadState({ kind: 'idle' });
      if (lastId) {
        selectSample(lastId);
        setSelection({ kind: 'item', targetId: lastId });
      }
      window.dispatchEvent(new CustomEvent('aus:doc-refresh'));
    } catch (err) {
      const reason = formatImportError(err, currentFile?.name);
      setUploadState({
        kind: 'refused',
        items: [
          {
            fileName: currentFile?.name,
            reason,
            mime: currentFile?.type || undefined,
            sizeBytes: currentFile?.size,
            ext: currentFile?.name ? extractFileExtension(currentFile.name) || undefined : undefined,
          },
        ],
      });
    }
  };

  useEffect(() => {
    const unsubDrag = subscribeDomiosDrag((ev: DomiosDragEvent) => {
      if (ev.phase === 'leave') {
        setHostDrag(null);
        return;
      }
      if (ev.phase === 'enter' || ev.phase === 'over') {
        const rawKinds = Array.isArray(ev.kinds) ? ev.kinds : [];
        const kinds = Array.from(
          new Set(rawKinds.map(normalizeExtension).filter((k) => k.length > 0)),
        );
        const unsupportedKinds = kinds.filter((k) => !SUPPORTED_AUDIO_EXTS.has(k));
        const count =
          typeof ev.count === 'number' && Number.isFinite(ev.count) && ev.count > 0
            ? Math.round(ev.count)
            : Math.max(1, kinds.length);
        setHostDrag({ count, kinds, unsupportedKinds });
      }
    });

    const unsubProgress = subscribeDomiosFilesProgress((ev: DomiosFilesProgressEvent) => {
      if (ev.phase === 'error' || ev.phase === 'cancelled') {
        setUploadState((prev) => (prev.kind === 'uploading' ? { kind: 'idle' } : prev));
        return;
      }
      const total = Math.max(1, typeof ev.fileCount === 'number' && ev.fileCount > 0 ? Math.round(ev.fileCount) : 1);
      const rawIdx = typeof ev.fileIndex === 'number' && ev.fileIndex >= 0 ? Math.floor(ev.fileIndex) : 0;
      const current = Math.min(total, rawIdx + 1);
      let percent = 0;
      if (typeof ev.totalBytes === 'number' && ev.totalBytes > 0 && typeof ev.bytesCopied === 'number') {
        percent = Math.max(0, Math.min(100, Math.round((ev.bytesCopied / ev.totalBytes) * 100)));
      } else if (
        typeof ev.fileTotalBytes === 'number' &&
        ev.fileTotalBytes > 0 &&
        typeof ev.fileBytesCopied === 'number'
      ) {
        percent = Math.max(0, Math.min(100, Math.round((ev.fileBytesCopied / ev.fileTotalBytes) * 100)));
      }
      const fileName = typeof ev.fileName === 'string' && ev.fileName.trim() ? ev.fileName.trim() : 'sample';
      setUploadState({
        kind: 'uploading',
        fileName,
        current,
        total,
        percent,
      });
    });

    const unsubFiles = subscribeDomiosFiles((ev: DomiosFilesEvent) => {
      dragDepthRef.current = 0;
      setDragging(false);
      setHostDrag(null);

      void (async () => {
        if (ev.ok === false || (ev.error && (!ev.files || ev.files.length === 0))) {
          const reason = formatDropRefusalReason(ev.error, { maxBytes: ev.maxBytes });
          const fallbackName =
            ev.error === 'directory_not_allowed'
              ? 'folder'
              : ev.error === 'drop_size_cap_exceeded'
                ? 'files'
                : 'sample';
          setUploadState({
            kind: 'refused',
            items: [
              {
                fileName: fallbackName,
                reason,
                mime: ev.error === 'directory_not_allowed' ? 'inode/directory' : undefined,
                maxBytes: ev.maxBytes,
              },
            ],
          });
          return;
        }

        const entries = Array.isArray(ev.files) ? ev.files : [];
        if (entries.length === 0) {
          setUploadState({ kind: 'idle' });
          return;
        }

        const refusals: SampleRefusal[] = [];
        let lastId: string | null = null;
        const currentSlug = slugRef.current;

        if (ev.source === 'host-inbox') {
          const valid: DomiosHostInboxFile[] = [];
          for (const entry of entries) {
            const name = entry.name || 'sample';
            const ext = extractFileExtension(name) || undefined;
            if (entry.error) {
              refusals.push({
                fileName: name,
                reason: formatDropRefusalReason(entry.error, {
                  maxBytes: ev.maxBytes,
                  ext,
                }),
                mime: entry.mime || (entry.error === 'directory_not_allowed' ? 'inode/directory' : undefined),
                sizeBytes: entry.size,
                maxBytes: entry.error === 'drop_size_cap_exceeded' ? ev.maxBytes : undefined,
                ext,
              });
              continue;
            }
            if (!isHostInboxEntry(entry) || !entry.path.trim()) {
              refusals.push({
                fileName: name,
                reason: formatDropRefusalReason('path_not_allowed'),
                mime: entry.mime,
                sizeBytes: entry.size,
                ext,
              });
              continue;
            }
            const clientRefusal = checkDroppedMetaRefusal({
              name,
              size: entry.size,
              mime: entry.mime,
            });
            if (clientRefusal) {
              refusals.push({
                fileName: name,
                reason: clientRefusal,
                mime: entry.mime,
                sizeBytes: entry.size,
                ext,
              });
              continue;
            }
            valid.push(entry);
          }

          for (let i = 0; i < valid.length; i += 1) {
            const item = valid[i];
            setUploadState({
              kind: 'uploading',
              fileName: item.name,
              current: i + 1,
              total: valid.length,
              percent: Math.round(((i + 0.35) / valid.length) * 100),
            });
            try {
              const res = await apiRef.current.post<{ sample?: Sample }>(
                `projects/${encodeURIComponent(currentSlug)}/samples/import-inbox`,
                { path: item.path, name: item.name },
              );
              if (res?.sample?.id) lastId = res.sample.id;
              setUploadState({
                kind: 'uploading',
                fileName: item.name,
                current: i + 1,
                total: valid.length,
                percent: Math.round(((i + 1) / valid.length) * 100),
              });
            } catch (err) {
              refusals.push({
                fileName: item.name,
                reason: formatImportError(err, item.name),
                mime: item.mime,
                sizeBytes: item.size,
                ext: extractFileExtension(item.name) || undefined,
              });
            }
          }
        } else {
          // Web client drop (`source: "html5"`, File objects)
          const valid: Array<{ file: File; name: string }> = [];
          for (const entry of entries) {
            const html5 = entry as DomiosHtml5File;
            const name = html5.name || html5.file?.name || 'sample';
            const ext = extractFileExtension(name) || undefined;
            if (html5.error) {
              refusals.push({
                fileName: name,
                reason: formatDropRefusalReason(html5.error, {
                  maxBytes: ev.maxBytes,
                  ext,
                }),
                mime:
                  html5.mime ||
                  html5.file?.type ||
                  (html5.error === 'directory_not_allowed' ? 'inode/directory' : undefined),
                sizeBytes: html5.size ?? html5.file?.size,
                maxBytes: html5.error === 'drop_size_cap_exceeded' ? ev.maxBytes : undefined,
                ext,
              });
              continue;
            }
            if (!html5.file) {
              refusals.push({
                fileName: name,
                reason: formatDropRefusalReason('unsupported_format'),
                mime: html5.mime,
                sizeBytes: html5.size,
                ext,
              });
              continue;
            }
            const clientRefusal =
              checkClientRefusal(html5.file) ??
              checkDroppedMetaRefusal({
                name,
                size: html5.file.size,
                mime: html5.file.type || html5.mime,
              });
            if (clientRefusal) {
              refusals.push({
                fileName: name,
                reason: clientRefusal,
                mime: html5.file.type || html5.mime,
                sizeBytes: html5.file.size,
                ext,
              });
              continue;
            }
            valid.push({ file: html5.file, name });
          }

          for (let i = 0; i < valid.length; i += 1) {
            const item = valid[i];
            setUploadState({
              kind: 'uploading',
              fileName: item.name,
              current: i + 1,
              total: valid.length,
              percent: Math.round(((i + 0.35) / valid.length) * 100),
            });
            try {
              const res = await uploadSampleFile(currentSlug, item.file);
              if (res?.sample?.id) lastId = res.sample.id;
              setUploadState({
                kind: 'uploading',
                fileName: item.name,
                current: i + 1,
                total: valid.length,
                percent: Math.round(((i + 1) / valid.length) * 100),
              });
            } catch (err) {
              refusals.push({
                fileName: item.name,
                reason: formatImportError(err, item.name),
                mime: item.file.type || undefined,
                sizeBytes: item.file.size,
                ext: extractFileExtension(item.name) || undefined,
              });
            }
          }
        }

        if (lastId) {
          selectSample(lastId);
          setSelection({ kind: 'item', targetId: lastId });
          window.dispatchEvent(new CustomEvent('aus:doc-refresh'));
        }

        if (refusals.length > 0) {
          setUploadState({
            kind: 'refused',
            items: refusals,
          });
        } else {
          setUploadState({ kind: 'idle' });
        }
      })();
    });

    return () => {
      unsubDrag();
      unsubProgress();
      unsubFiles();
    };
  }, [selectSample, setSelection]);

  const activeSampleId = selectedSampleId ?? doc.samples[0]?.id ?? null;
  const isDragging = dragging || hostDrag !== null;
  const dragRefused = Boolean(hostDrag && hostDrag.unsupportedKinds.length > 0);
  const showDropZone = doc.samples.length === 0 || isDragging;

  const dropZoneTitle = hostDrag
    ? dragRefused
      ? `Can't add ${plural(hostDrag.count, 'file')}${
          hostDrag.kinds.length > 0 ? ` (${hostDrag.kinds.map((k) => `.${k}`).join(', ')})` : ''
        }`
      : `Drop ${plural(hostDrag.count, 'audio file')} to add`
    : dragging
      ? 'Drop audio files to add'
      : 'Drop audio files here or click Add sample';

  const dropZoneSubtitle = hostDrag
    ? dragRefused
      ? `Unsupported format (${hostDrag.unsupportedKinds.map((k) => `.${k}`).join(', ')}) — drop WAV or audio files only.`
      : hostDrag.kinds.length > 0
        ? `${hostDrag.kinds.map((k) => `.${k}`).join(', ')} · Release to import into this project`
        : 'Release to import into this project'
    : dragging
      ? 'Release to import into this project'
      : 'WAV, MP3, FLAC or OGG';

  return (
    <div
      data-testid="library-panel"
      className="flex h-full flex-col gap-3 overflow-y-auto p-3 text-sm"
      style={{ background: 'var(--ct-sidebar-bg, var(--ct-bg))', color: 'var(--ct-fg)' }}
      onDragEnter={(e) => {
        e.preventDefault();
        if (hasDomiosOnDrag()) return;
        dragDepthRef.current += 1;
        setDragging(true);
      }}
      onDragOver={(e) => {
        e.preventDefault();
        if (hasDomiosOnDrag()) return;
        if (!dragging) setDragging(true);
      }}
      onDragLeave={(e) => {
        e.preventDefault();
        if (hasDomiosOnDrag()) return;
        dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
        if (dragDepthRef.current === 0) setDragging(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        dragDepthRef.current = 0;
        setDragging(false);
        if (hasDomiosOnFiles()) return;
        void handleFiles(e.dataTransfer?.files ?? null);
      }}
    >
      <section aria-label="Samples" className="flex flex-col gap-1.5">
        <div className="flex items-center justify-between gap-2">
          <h2 className="flex items-center gap-1.5 text-xs font-medium" style={{ color: 'var(--ct-fg)' }}>
            <IconWaveSine size={14} aria-hidden="true" style={{ color: 'var(--ct-muted-fg)' }} />
            <span>Samples</span>
            <span className="font-mono text-[11px] tabular-nums" style={{ color: 'var(--ct-muted-fg)' }}>
              {doc.samples.length}
            </span>
          </h2>
          <button
            type="button"
            className="aus-btn-quiet inline-flex items-center gap-1 rounded px-2 py-1 text-xs focus-visible:outline-2 focus-visible:outline-[var(--ct-accent)]"
            onClick={() => fileInputRef.current?.click()}
            disabled={uploading}
          >
            <IconUpload size={13} aria-hidden="true" />
            <span>{uploading ? 'Adding…' : 'Add sample'}</span>
          </button>
          <input
            ref={fileInputRef}
            type="file"
            accept="audio/*,.wav"
            multiple
            className="hidden"
            aria-label="Upload audio sample"
            onChange={(e) => {
              void handleFiles(e.target.files);
              e.target.value = '';
            }}
          />
        </div>

        {showDropZone && (
          <div
            data-testid="sample-drop-zone"
            data-state={isDragging ? 'dragging' : 'empty'}
            data-refused={dragRefused ? 'true' : undefined}
            role={dragRefused ? 'alert' : undefined}
            className="rounded px-2.5 py-2.5 text-xs transition-colors"
            style={{
              border: dragRefused
                ? '1.5px dashed var(--ct-err)'
                : isDragging
                  ? '1.5px dashed var(--ct-accent)'
                  : '1px dashed var(--ct-border)',
              background: dragRefused
                ? 'color-mix(in srgb, var(--ct-err) 10%, var(--ct-surface))'
                : isDragging
                  ? 'color-mix(in srgb, var(--ct-accent) 10%, var(--ct-surface))'
                  : 'var(--ct-surface)',
              color: dragRefused ? 'var(--ct-err)' : isDragging ? 'var(--ct-fg)' : 'var(--ct-muted-fg)',
            }}
          >
            <div className="font-medium">{dropZoneTitle}</div>
            <div
              className="mt-0.5 text-[11px]"
              style={{ color: dragRefused ? 'var(--ct-fg)' : 'var(--ct-muted-fg)' }}
            >
              {dropZoneSubtitle}
            </div>
          </div>
        )}

        {uploadState.kind === 'uploading' && (
          <div
            data-testid="sample-upload-progress"
            role="progressbar"
            aria-label="Adding sample"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={uploadState.percent}
            className="flex flex-col gap-1.5 rounded px-2.5 py-2 text-xs"
            style={{
              background: 'var(--ct-surface)',
              border: '1px solid var(--ct-border)',
              color: 'var(--ct-fg)',
            }}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="truncate font-medium">
                {uploadState.total > 1
                  ? `Adding ${uploadState.current} of ${uploadState.total}: ${uploadState.fileName}`
                  : `Adding ${uploadState.fileName}…`}
              </span>
              <span className="shrink-0 font-mono text-[11px] tabular-nums" style={{ color: 'var(--ct-muted-fg)' }}>
                {uploadState.percent}%
              </span>
            </div>
            <div
              className="h-1 w-full overflow-hidden rounded-full"
              style={{ background: 'var(--ct-border)' }}
            >
              <div
                className="h-full transition-all"
                style={{
                  width: `${uploadState.percent}%`,
                  background: 'var(--ct-accent)',
                }}
              />
            </div>
          </div>
        )}

        {uploadState.kind === 'refused' && (
          <div
            role="alert"
            data-testid="sample-upload-refused"
            className="flex flex-col gap-1 rounded border px-2 py-1.5 text-xs"
            style={{
              backgroundColor: 'var(--ct-surface)',
              borderColor: 'var(--ct-border)',
              color: 'var(--ct-fg)',
            }}
          >
            <div className="flex items-start justify-between gap-2">
              <div className="flex min-w-0 items-start gap-1.5">
                <span
                  aria-hidden="true"
                  data-testid="sample-refused-dot"
                  className="aus-dot aus-dot-failed mt-[5px] shrink-0"
                  style={{ backgroundColor: 'var(--ct-err)' }}
                />
                <span
                  data-testid="sample-refused-line"
                  className="min-w-0 break-words leading-snug"
                  style={{ color: 'var(--ct-fg)' }}
                >
                  {formatRefusalHeadline(uploadState.items)}
                </span>
              </div>
              <button
                type="button"
                aria-label="Dismiss sample error"
                className="shrink-0 rounded p-0.5 hover:bg-[var(--ct-bg-hover)] focus-visible:outline-2 focus-visible:outline-[var(--ct-accent)]"
                style={{ color: 'var(--ct-muted-fg)' }}
                onClick={() => setUploadState({ kind: 'idle' })}
              >
                <IconX size={13} aria-hidden="true" />
              </button>
            </div>
            <details
              className="aus-ids-details pl-3"
              data-testid="sample-refused-details"
            >
              <summary>
                <IconChevronRight size={11} aria-hidden="true" className="aus-details-chevron" />
                <span>Details</span>
              </summary>
              {uploadState.items.length === 1 ? (
                <dl
                  className="mt-1 grid grid-cols-[auto_1fr] gap-x-2 gap-y-0.5 text-[11px]"
                  style={{ color: 'var(--ct-muted-fg)' }}
                >
                  <dt>MIME</dt>
                  <dd className="truncate font-mono tabular-nums" style={{ color: 'var(--ct-fg)' }}>
                    {formatRefusalMime(uploadState.items[0])}
                  </dd>
                  <dt>Size</dt>
                  <dd className="font-mono tabular-nums" style={{ color: 'var(--ct-fg)' }}>
                    {formatRefusalSize(uploadState.items[0])}
                  </dd>
                  {typeof uploadState.items[0].maxBytes === 'number' && uploadState.items[0].maxBytes > 0 && (
                    <>
                      <dt>Limit</dt>
                      <dd className="font-mono tabular-nums" style={{ color: 'var(--ct-fg)' }}>
                        {formatByteCap(uploadState.items[0].maxBytes)}
                      </dd>
                    </>
                  )}
                </dl>
              ) : (
                <ul className="mt-1 flex flex-col gap-1 text-[11px]" style={{ color: 'var(--ct-muted-fg)' }}>
                  {uploadState.items.map((item, idx) => (
                    <li key={`${item.fileName ?? 'file'}-${idx}`} className="flex flex-col">
                      <span style={{ color: 'var(--ct-fg)' }}>
                        {item.fileName ? `${item.fileName}: ` : ''}
                        {item.reason}
                      </span>
                      <span className="font-mono tabular-nums">
                        {formatRefusalMime(item)} · {formatRefusalSize(item)}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </details>
          </div>
        )}

        {doc.samples.length > 0 && (
          <ol className="flex flex-col gap-0.5">
            {doc.samples.map((sample) => {
              const isSelected =
                activeSampleId === sample.id ||
                (selection?.kind === 'item' && selection.targetId === sample.id);
              const meta =
                sample.slices.length > 0
                  ? `${formatSeconds(sample.durationSec)} · ${plural(sample.slices.length, 'slice')}`
                  : formatSeconds(sample.durationSec);
              return (
                <li key={sample.id}>
                  <SharedListRow
                    agentId={`sample:${sample.id}`}
                    label={sample.name}
                    meta={meta}
                    ariaLabel={`${sample.name} (${meta})`}
                    selected={isSelected}
                    changed={changedIds.has(sample.id)}
                    onClick={() => {
                      selectSample(sample.id);
                      setSelection({ kind: 'item', targetId: sample.id });
                    }}
                  />
                </li>
              );
            })}
          </ol>
        )}
      </section>

      <section
        aria-label="Instruments"
        className="flex flex-col gap-1.5 border-t pt-2.5"
        style={{ borderColor: 'var(--ct-border)' }}
      >
        <h2 className="flex items-center gap-1.5 text-xs font-medium" style={{ color: 'var(--ct-fg)' }}>
          <IconMusic size={14} aria-hidden="true" style={{ color: 'var(--ct-muted-fg)' }} />
          <span>Instruments</span>
          <span className="font-mono text-[11px] tabular-nums" style={{ color: 'var(--ct-muted-fg)' }}>
            {doc.instruments.length}
          </span>
        </h2>
        {doc.instruments.length === 0 ? (
          <p className="text-xs" style={{ color: 'var(--ct-muted-fg)' }}>
            No instruments in this project.
          </p>
        ) : (
          <ol className="flex flex-col gap-0.5">
            {doc.instruments.map((ins) => {
              const isSelected = selection?.kind === 'item' && selection.targetId === ins.id;
              const engineLabel = formatEngineLabel(ins.engine);
              return (
                <li key={ins.id}>
                  <SharedListRow
                    agentId={`instrument:${ins.id}`}
                    label={ins.name}
                    meta={engineLabel}
                    ariaLabel={`${ins.name} (${engineLabel} instrument)`}
                    selected={isSelected}
                    changed={changedIds.has(ins.id)}
                    onClick={() => setSelection({ kind: 'item', targetId: ins.id })}
                  />
                </li>
              );
            })}
          </ol>
        )}
      </section>

      <section
        aria-label="Patterns"
        className="flex flex-col gap-1.5 border-t pt-2.5"
        style={{ borderColor: 'var(--ct-border)' }}
      >
        <h2 className="flex items-center gap-1.5 text-xs font-medium" style={{ color: 'var(--ct-fg)' }}>
          <IconLayoutList size={14} aria-hidden="true" style={{ color: 'var(--ct-muted-fg)' }} />
          <span>Patterns</span>
          <span className="font-mono text-[11px] tabular-nums" style={{ color: 'var(--ct-muted-fg)' }}>
            {doc.patterns.length}
          </span>
        </h2>
        {doc.patterns.length === 0 ? (
          <p className="text-xs" style={{ color: 'var(--ct-muted-fg)' }}>
            No patterns in this project.
          </p>
        ) : (
          <ol className="flex flex-col gap-0.5">
            {doc.patterns.map((pat) => {
              const isSelected = selection?.kind === 'item' && selection.targetId === pat.id;
              const meta = `${formatLength(doc, pat.lengthBeats)} · ${plural(pat.notes.length, 'note')}`;
              return (
                <li key={pat.id}>
                  <SharedListRow
                    agentId={`pattern:${pat.id}`}
                    label={pat.name}
                    meta={meta}
                    ariaLabel={`${pat.name} (${meta})`}
                    selected={isSelected}
                    changed={changedIds.has(pat.id)}
                    onClick={() => setSelection({ kind: 'item', targetId: pat.id })}
                  />
                </li>
              );
            })}
          </ol>
        )}
      </section>
    </div>
  );
}

interface PeaksResponse {
  peaks: Array<[number, number]>;
}

interface TransientsResponse {
  onsets: number[];
}

export function SamplePanel({ slug, doc, changedIds, api }: PanelProps) {
  const selectedSampleId = useLibraryView((s) => s.selectedSampleId);
  const selectSample = useLibraryView((s) => s.selectSample);
  const selection = useSelection((s) => s.selection);
  const setSelection = useSelection((s) => s.set);
  const themeTick = useThemeTick();

  const sample: Sample | undefined = useMemo(() => {
    if (selectedSampleId) {
      const found = doc.samples.find((s) => s.id === selectedSampleId);
      if (found) return found;
    }
    if (selection?.kind === 'sample_range') {
      const found = doc.samples.find((s) => s.id === selection.sampleId);
      if (found) return found;
    }
    if (selection?.kind === 'item') {
      const bySample = doc.samples.find((s) => s.id === selection.targetId);
      if (bySample) return bySample;
      const bySlice = doc.samples.find((s) => s.slices.some((sl) => sl.id === selection.targetId));
      if (bySlice) return bySlice;
    }
    return doc.samples[0];
  }, [doc.samples, selectedSampleId, selection]);

  const laneHueIdx = useMemo(
    () => (sample ? resolveSampleLaneHueIndex(doc, sample) : null),
    [doc, sample],
  );
  const laneHue = laneHueIdx !== null ? laneHueVars(laneHueIdx) : null;

  const [peaks, setPeaks] = useState<Array<[number, number]>>([]);
  const [transients, setTransients] = useState<number[]>([]);
  const [playing, setPlaying] = useState(false);
  const [auditionSec, setAuditionSec] = useState<number | null>(null);
  const [zoom, setZoom] = useState<number>(1);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const innerRef = useRef<HTMLDivElement | null>(null);
  const dragStartSecRef = useRef<number | null>(null);
  const dragStartXRef = useRef<number | null>(null);
  const dragMovedRef = useRef<boolean>(false);

  useEffect(() => {
    if (sample && sample.id !== selectedSampleId && !selectedSampleId) {
      selectSample(sample.id);
    }
  }, [sample, selectedSampleId, selectSample]);

  useEffect(() => {
    if (!sample) {
      setPeaks([]);
      setTransients([]);
      return;
    }
    let cancelled = false;
    api
      .get<PeaksResponse>(`projects/${encodeURIComponent(slug)}/samples/${encodeURIComponent(sample.id)}/peaks?px=600`)
      .then((res) => {
        if (!cancelled && Array.isArray(res?.peaks)) setPeaks(res.peaks);
      })
      .catch(() => {
        if (!cancelled) setPeaks([]);
      });
    api
      .get<TransientsResponse>(`projects/${encodeURIComponent(slug)}/samples/${encodeURIComponent(sample.id)}/transients`)
      .then((res) => {
        if (!cancelled && Array.isArray(res?.onsets)) setTransients(res.onsets);
      })
      .catch(() => {
        if (!cancelled) setTransients([]);
      });
    return () => {
      cancelled = true;
    };
  }, [slug, sample?.id, sample?.sha256, api]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !sample) return;
    const ctx = canvas.getContext?.('2d');
    if (!ctx) return;

    const width = canvas.width;
    const height = canvas.height;
    const dur = Math.max(sample.durationSec, 1e-6);

    ctx.clearRect(0, 0, width, height);

    // Center zero line using token border color
    ctx.strokeStyle = readCssColor(canvas, '--ct-border', 'rgba(128, 128, 128, 0.25)');
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, height / 2);
    ctx.lineTo(width, height / 2);
    ctx.stroke();

    // Waveform peaks in lane hue (or --ct-fg at 70% when no lane uses the sample)
    if (peaks.length > 0) {
      if (laneHueIdx !== null) {
        ctx.fillStyle = readCssColor(canvas, `--aus-hue-${laneHueIdx}`, '#3b82f6');
        ctx.globalAlpha = 1;
      } else {
        ctx.fillStyle = readCssColor(canvas, '--ct-fg', '#c9d1d9');
        ctx.globalAlpha = 0.7;
      }
      const step = width / peaks.length;
      const mid = height / 2;
      for (let i = 0; i < peaks.length; i += 1) {
        const [minV, maxV] = peaks[i];
        const yTop = mid - maxV * (height * 0.45);
        const yBot = mid - minV * (height * 0.45);
        const barH = Math.max(1, yBot - yTop);
        ctx.fillRect(i * step, yTop, Math.max(1, step - 0.5), barH);
      }
      ctx.globalAlpha = 1;
    }

    // Subtle transient ticks in muted foreground token
    if (transients.length > 0) {
      ctx.strokeStyle = readCssColor(canvas, '--ct-muted-fg', '#89919a');
      ctx.globalAlpha = 0.45;
      ctx.lineWidth = 1;
      for (const t of transients) {
        const x = (t / dur) * width;
        ctx.beginPath();
        ctx.moveTo(x, 0);
        ctx.lineTo(x, 10);
        ctx.stroke();
      }
      ctx.globalAlpha = 1;
    }
  }, [sample, peaks, transients, laneHueIdx, themeTick]);

  // Sync audition state from shell transport (CONTRACT §14.1–§14.2)
  useEffect(() => {
    const onPlayhead = (ev: Event) => {
      const detail = (ev as CustomEvent<PlayheadEventDetail>).detail;
      if (!detail || !sample) return;
      if (detail.source === 'audition' && detail.auditionSampleId === sample.id && detail.playing) {
        setPlaying(true);
        setAuditionSec(detail.sec);
      } else {
        setPlaying(false);
        setAuditionSec(null);
      }
    };
    window.addEventListener('aus:playhead', onPlayhead);
    return () => window.removeEventListener('aus:playhead', onPlayhead);
  }, [sample]);

  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        setZoom((prev) => {
          const factor = e.deltaY < 0 ? 1.25 : 1 / 1.25;
          return Math.round(Math.max(1, Math.min(16, prev * factor)) * 100) / 100;
        });
      } else if (e.shiftKey && Math.abs(e.deltaY) > 0) {
        el.scrollLeft += e.deltaY;
      }
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [sample?.id]);

  const togglePlay = () => {
    if (!sample) return;
    if (playing) {
      dispatchTransportCommand({ cmd: 'audition-stop' });
      setPlaying(false);
      return;
    }
    dispatchTransportCommand({
      cmd: 'audition',
      sampleId: sample.id,
      startSec: sample.trim?.startSec ?? 0,
      endSec: sample.trim?.endSec ?? sample.durationSec,
      loop: false,
    });
  };

  const handleLoopRegion = () => {
    if (!sample) return;
    const region =
      sample.loop ??
      (selection?.kind === 'sample_range' && selection.sampleId === sample.id
        ? { startSec: selection.startSec, endSec: selection.endSec }
        : { startSec: 0, endSec: sample.durationSec });
    dispatchTransportCommand({
      cmd: 'audition',
      sampleId: sample.id,
      startSec: region.startSec,
      endSec: region.endSec,
      loop: true,
    });
  };

  if (!sample) {
    return (
      <section
        aria-label="Sample view" data-agent-id="editor:sample"
        className="flex h-full flex-col items-center justify-center p-4 text-center"
        style={{ background: 'var(--ct-surface)', color: 'var(--ct-fg)' }}
      >
        <p className="text-sm font-medium">No sample selected</p>
        <p className="mt-1 text-xs" style={{ color: 'var(--ct-muted-fg)' }}>
          Add a sample to see its waveform and slices.
        </p>
      </section>
    );
  }

  const dur = Math.max(sample.durationSec, 1e-6);

  const clientXToSec = (clientX: number): number => {
    const target = innerRef.current ?? viewportRef.current;
    const rect = target?.getBoundingClientRect();
    const fallbackWidth = 900 * zoom;
    const width = rect && rect.width > 0 ? rect.width : fallbackWidth;
    const left = rect ? rect.left : 0;
    const ratio = Math.max(0, Math.min(1, (clientX - left) / width));
    return Math.round(ratio * dur * 10000) / 10000;
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    // Ignore clicks on slice marker buttons
    if ((e.target as HTMLElement).closest('button')) return;
    const startSec = clientXToSec(e.clientX);
    dragStartSecRef.current = startSec;
    dragStartXRef.current = e.clientX;
    dragMovedRef.current = false;
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (dragStartSecRef.current === null) return;
    if (dragStartXRef.current !== null && Math.abs(e.clientX - dragStartXRef.current) >= 3) {
      dragMovedRef.current = true;
    }
    const current = clientXToSec(e.clientX);
    const startSec = Math.min(dragStartSecRef.current, current);
    const endSec = Math.max(dragStartSecRef.current, current);
    if (endSec > startSec + 0.001) {
      setSelection({ kind: 'sample_range', sampleId: sample.id, startSec, endSec });
    }
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (dragStartSecRef.current === null) return;
    const startOrigin = dragStartSecRef.current;
    const end = clientXToSec(e.clientX);
    const startSec = Math.min(startOrigin, end);
    const endSec = Math.max(startOrigin, end);
    const moved = dragMovedRef.current;
    dragStartSecRef.current = null;
    dragStartXRef.current = null;
    dragMovedRef.current = false;
    if (moved && endSec > startSec + 0.001) {
      setSelection({ kind: 'sample_range', sampleId: sample.id, startSec, endSec });
    } else {
      // Waveform click without drag -> audition from clicked position (CONTRACT §14.4)
      dispatchTransportCommand({
        cmd: 'audition',
        sampleId: sample.id,
        startSec: startOrigin,
        endSec: sample.trim?.endSec ?? sample.durationSec,
        loop: false,
      });
    }
  };

  const activeRange =
    selection?.kind === 'sample_range' && selection.sampleId === sample.id ? selection : null;
  const selectedSlice = (() => {
    if (selection?.kind === 'item') {
      return sample.slices.find((sl) => sl.id === selection.targetId) ?? null;
    }
    if (activeRange) {
      return (
        sample.slices.find(
          (sl) =>
            Math.abs(sl.startSec - activeRange.startSec) < 1e-4 &&
            Math.abs(sl.endSec - activeRange.endSec) < 1e-4,
        ) ?? null
      );
    }
    return null;
  })();
  const highlightedRange =
    activeRange ??
    (selectedSlice ? { startSec: selectedSlice.startSec, endSec: selectedSlice.endSec } : null);
  const sliceLineColor = 'var(--ct-border)';

  return (
    <section
      aria-label={`Sample ${sample.name}`} data-agent-id="editor:sample"
      className="flex h-full flex-col gap-2 overflow-hidden p-3 text-xs"
      style={{ background: 'var(--ct-surface)', color: 'var(--ct-fg)' }}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <button
            type="button"
            className="aus-btn-quiet inline-flex items-center gap-1 rounded px-2 py-1 text-xs focus-visible:outline-2 focus-visible:outline-[var(--ct-accent)]"
            onClick={togglePlay}
            aria-label={playing ? `Stop ${sample.name}` : `Play ${sample.name}`}
          >
            {playing ? <IconPlayerStop size={13} aria-hidden="true" /> : <IconPlayerPlay size={13} aria-hidden="true" />}
            <span>{playing ? 'Stop' : 'Play'}</span>
          </button>
          <button
            type="button"
            className="aus-btn-quiet inline-flex items-center gap-1 rounded px-2 py-1 text-xs focus-visible:outline-2 focus-visible:outline-[var(--ct-accent)]"
            onClick={handleLoopRegion}
            aria-label="Loop region"
            title="Audition loop region"
          >
            <IconRepeat size={13} aria-hidden="true" />
            <span>Loop region</span>
          </button>
          <span className="font-medium" style={{ color: 'var(--ct-fg)' }}>
            {sample.name}
          </span>
          <span className="font-mono tabular-nums" style={{ color: 'var(--ct-muted-fg)' }}>
            {formatSeconds(sample.durationSec)} · {formatSampleRate(sample.sampleRate)} · {formatChannels(sample.channels)}
            {sample.rootNote !== undefined ? ` · Root ${formatMidiNote(sample.rootNote)}` : ''}
            {zoom > 1 ? ` · ${Math.round(zoom * 100)}%` : ''}
          </span>
        </div>

        <div className="flex items-center gap-3 font-mono tabular-nums" style={{ color: 'var(--ct-muted-fg)' }}>
          {sample.trim && (
            <span>
              Trim {formatSeconds(sample.trim.startSec)}–{formatSeconds(sample.trim.endSec)}
            </span>
          )}
          {sample.loop && (
            <span>
              Loop {formatSeconds(sample.loop.startSec)}–{formatSeconds(sample.loop.endSec)}
            </span>
          )}
          {activeRange && (
            <span style={{ color: 'var(--ct-accent)' }}>
              Selected {formatSeconds(activeRange.startSec)}–{formatSeconds(activeRange.endSec)}
            </span>
          )}
        </div>
      </div>

      <div
        ref={viewportRef}
        data-testid="waveform-viewport"
        data-zoom={zoom}
        className="relative flex-1 min-h-[110px] select-none overflow-x-auto overflow-y-hidden rounded border"
        style={{
          background: 'var(--ct-bg)',
          borderColor: 'var(--ct-border)',
        }}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
      >
        <div
          ref={innerRef}
          className="relative h-full"
          style={{ width: `${zoom * 100}%`, background: 'var(--ct-bg)' }}
        >
          <canvas
            ref={canvasRef}
            width={900}
            height={160}
            aria-label={`Waveform for ${sample.name}`}
            data-testid="sample-waveform-canvas"
            data-lane-hue={laneHueIdx !== null ? String(laneHueIdx) : 'none'}
            data-wave-color={laneHue ? laneHue.hue : 'var(--ct-fg)'}
            data-wave-alpha={laneHue ? '1' : '0.7'}
            className="block h-full w-full"
            style={{ backgroundColor: 'var(--ct-bg)' }}
          />

          {/* Trim shading outside [trim.startSec, trim.endSec] */}
          {sample.trim && sample.trim.startSec > 0 && (
            <div
              aria-hidden="true"
              className="pointer-events-none absolute top-0 bottom-0 left-0"
              style={{
                width: `${(sample.trim.startSec / dur) * 100}%`,
                background: 'color-mix(in srgb, var(--ct-muted) 22%, transparent)',
              }}
            />
          )}
          {sample.trim && sample.trim.endSec < dur && (
            <div
              aria-hidden="true"
              className="pointer-events-none absolute top-0 bottom-0 right-0"
              style={{
                left: `${(sample.trim.endSec / dur) * 100}%`,
                background: 'color-mix(in srgb, var(--ct-muted) 22%, transparent)',
              }}
            />
          )}

          {/* Loop band: neutral band with 1px accent edges */}
          {sample.loop && (
            <div
              role="region"
              data-testid="sample-loop-band"
              data-agent-id={`${sample.id}:loop`}
              data-aus-changed={changedIds.has(sample.id) ? 'true' : undefined}
              aria-label={`Loop region for ${sample.name} (${formatSeconds(sample.loop.startSec)} to ${formatSeconds(sample.loop.endSec)})`}
              className="pointer-events-none absolute top-0 bottom-0"
              style={{
                left: `${(sample.loop.startSec / dur) * 100}%`,
                width: `${((sample.loop.endSec - sample.loop.startSec) / dur) * 100}%`,
                background: 'var(--aus-loop-band)',
                borderLeft: '1px solid var(--aus-loop-edge)',
                borderRight: '1px solid var(--aus-loop-edge)',
              }}
            />
          )}

          {/* Active slice / sample_range selection: 2px accent ring with 2px --ct-bg gap (inset so overflow-y-hidden never clips it) */}
          {highlightedRange && (
            <div
              aria-hidden="true"
              data-testid="sample-selection-range"
              data-selected="true"
              data-selected-slice-id={selectedSlice?.id}
              className="pointer-events-none absolute top-0 bottom-0 rounded-sm"
              style={{
                left: `${(highlightedRange.startSec / dur) * 100}%`,
                width: `${((highlightedRange.endSec - highlightedRange.startSec) / dur) * 100}%`,
                background: 'transparent',
                boxShadow:
                  'inset 0 0 0 2px var(--aus-selection-ring), inset 0 0 0 4px var(--aus-selection-gap)',
              }}
            />
          )}

          {/* Audition playhead in accent */}
          {auditionSec !== null && (
            <div
              aria-hidden="true"
              data-testid="waveform-playhead"
              className="pointer-events-none absolute top-0 bottom-0 w-px"
              style={{
                left: `${Math.max(0, Math.min(100, (auditionSec / dur) * 100))}%`,
                background: 'var(--ct-accent)',
              }}
            />
          )}

          {/* Slices: 1px hairlines in --ct-border, never zebra shaded; only loop band shades */}
          {sample.slices.map((slice, idx) => {
            const leftPct = (slice.startSec / dur) * 100;
            const label = slice.name || `Slice ${idx + 1}`;
            const isSliceSelected = selectedSlice?.id === slice.id;
            return (
              <button
                key={slice.id}
                type="button"
                data-agent-id={slice.id}
                data-aus-changed={changedIds.has(slice.id) ? 'true' : undefined}
                data-slice-color={sliceLineColor}
                data-selected={isSliceSelected ? 'true' : undefined}
                aria-pressed={isSliceSelected}
                aria-label={`Slice ${label} (${formatSeconds(slice.startSec)} to ${formatSeconds(slice.endSec)})`}
                className="absolute top-0 bottom-0 w-px cursor-pointer border-0 p-0 focus-visible:outline-2 focus-visible:outline-[var(--ct-accent)]"
                style={{
                  left: `${leftPct}%`,
                  background: sliceLineColor,
                  zIndex: isSliceSelected ? 10 : undefined,
                }}
                onClick={() => {
                  setSelection({
                    kind: 'sample_range',
                    sampleId: sample.id,
                    startSec: slice.startSec,
                    endSec: slice.endSec,
                  });
                  dispatchTransportCommand({
                    cmd: 'audition',
                    sampleId: sample.id,
                    sliceId: slice.id,
                    startSec: slice.startSec,
                    endSec: slice.endSec,
                    loop: false,
                  });
                }}
              >
                <span
                  data-testid={`slice-label-${slice.id}`}
                  className="absolute top-1 left-1 whitespace-nowrap rounded border px-1 py-0.5 text-[10px] font-medium"
                  style={{
                    backgroundColor: 'var(--ct-surface)',
                    color: 'var(--ct-fg)',
                    borderColor: isSliceSelected ? 'var(--ct-accent)' : 'var(--ct-border)',
                    outlineWidth: isSliceSelected ? '2px' : undefined,
                    outlineStyle: isSliceSelected ? 'solid' : undefined,
                    outlineColor: isSliceSelected ? 'var(--aus-selection-ring)' : undefined,
                    outlineOffset: isSliceSelected ? '2px' : undefined,
                    boxShadow: isSliceSelected
                      ? '0 0 0 2px var(--aus-selection-gap)'
                      : undefined,
                  }}
                >
                  {label}
                </span>
              </button>
            );
          })}
        </div>
      </div>
    </section>
  );
}

const libraryUiModule: UiModule = {
  panels: [
    {
      id: 'library',
      title: 'Library',
      region: 'left',
      order: 10,
      component: LibraryPanel,
    },
    {
      id: 'sample-editor',
      title: 'Sample',
      region: 'centre-bottom',
      order: 10,
      component: SamplePanel,
    },
  ],
};

export default libraryUiModule;
