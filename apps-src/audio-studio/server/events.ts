import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { EventBus, RenderManifest, StudioConfig, StudioEvent } from '../src/shared/contract';
import { readUndo, type HistoryRecord } from './changelog';
import { withProjectFileLock } from './lock';
import { readProjectHead } from './project-locator.mjs';

export interface InternalEventBus extends EventBus {
  onAny(fn: (e: StudioEvent) => void): () => void;
}

export function createEventBus(): InternalEventBus {
  const listeners = new Map<StudioEvent['type'], Set<(e: StudioEvent) => void>>();
  const anyListeners = new Set<(e: StudioEvent) => void>();

  return {
    emit(e: StudioEvent) {
      const typed = listeners.get(e.type);
      if (typed) {
        for (const fn of [...typed]) {
          try {
            fn(e);
          } catch {
            // Isolate listener errors from emitter flow.
          }
        }
      }
      for (const fn of [...anyListeners]) {
        try {
          fn(e);
        } catch {
          // Isolate listener errors from emitter flow.
        }
      }
    },

    on<T extends StudioEvent['type']>(
      type: T,
      fn: (e: Extract<StudioEvent, { type: T }>) => void,
    ): () => void {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      const wrapped = fn as (e: StudioEvent) => void;
      set.add(wrapped);
      return () => {
        set?.delete(wrapped);
        if (set && set.size === 0) {
          listeners.delete(type);
        }
      };
    },

    onAny(fn: (e: StudioEvent) => void): () => void {
      anyListeners.add(fn);
      return () => {
        anyListeners.delete(fn);
      };
    },
  };
}

export interface WorkspaceEventRelay {
  retain(project: string): () => void;
  scanNow(project: string): Promise<void>;
  resetProjectsRoot(): void;
  dispose(): void;
}

interface WatchedProjectState {
  refCount: number;
  initialized: boolean;
  scanning: boolean;
  inFlightScan: Promise<void> | null;
  rescanQueued: boolean;
  changelogOffset: number;
  historyStem: string;
  seenEntryIds: Set<string>;
  seenAskIds: Set<string>;
  asksSignature: string;
  seenSavedRev: number;
  seenRenderRev: number;
  seenRenderKey: string;
  watchers: fsSync.FSWatcher[];
  pollTimer: ReturnType<typeof setInterval> | null;
  debounceTimer: ReturnType<typeof setTimeout> | null;
}

function addBounded(set: Set<string>, value: string, max = 512): void {
  set.add(value);
  if (set.size > max) {
    const first = set.values().next().value;
    if (first !== undefined) set.delete(first);
  }
}

/**
 * Watches `changelog.jsonl`, `saves.json`, and `latest.json` ONLY for projects that currently
 * have active SSE subscribers, emitting cross-process `ops_applied` / `ask_created` /
 * `project_saved` / `render_done` events for writes made by other backend processes.
 */
export function createWorkspaceEventRelay(opts: {
  config: StudioConfig;
  events: InternalEventBus;
  pollIntervalMs?: number;
}): WorkspaceEventRelay {
  const { config, events } = opts;
  const pollIntervalMs = Math.max(1_000, opts.pollIntervalMs ?? 1_200);
  const projects = new Map<string, WatchedProjectState>();
  const localEntries = new Map<string, Set<string>>();
  const localSavedRev = new Map<string, number>();
  const localRenderKey = new Map<string, string>();
  let rootGeneration = 0;
  let relaying = false;
  let disposed = false;

  const unsubLocal = events.onAny((ev) => {
    if (relaying) return;
    const slug = ev.project;
    if (ev.type === 'ops_applied') {
      let set = localEntries.get(slug);
      if (!set) {
        set = new Set();
        localEntries.set(slug, set);
      }
      addBounded(set, ev.entryId);
      const st = projects.get(slug);
      if (st) addBounded(st.seenEntryIds, ev.entryId);
    } else if (ev.type === 'ask_created') {
      projects.get(slug)?.seenAskIds.add(ev.askId);
    } else if (ev.type === 'project_saved') {
      const next = Math.max(localSavedRev.get(slug) ?? -1, ev.revision);
      localSavedRev.set(slug, next);
      const st = projects.get(slug);
      if (st) st.seenSavedRev = Math.max(st.seenSavedRev, ev.revision);
    } else if (ev.type === 'render_done') {
      const key = `${ev.revision}:${ev.latest?.renderedAt ?? ''}`;
      localRenderKey.set(slug, key);
      const st = projects.get(slug);
      if (st) {
        st.seenRenderRev = Math.max(st.seenRenderRev, ev.revision);
        st.seenRenderKey = key;
      }
    }
  });

  const emitRelayed = (ev: StudioEvent) => {
    relaying = true;
    try {
      events.emit(ev);
    } finally {
      relaying = false;
    }
  };

  async function readChangelogSlice(slug: string, st: WatchedProjectState, projectsRoot: string, gen: number): Promise<HistoryRecord[]> {
    let committed: number;
    let stem: string;
    try { const head = await readProjectHead(path.join(projectsRoot, slug)); committed = head.historyLen; stem = head.history ?? 'changelog'; } catch { return []; }
    if (gen !== rootGeneration || disposed || projects.get(slug) !== st) return [];
    if (stem !== st.historyStem) { st.historyStem = stem; st.changelogOffset = 0; }
    const filePath = path.join(projectsRoot, slug, `${stem}.jsonl`);
    const startOffset = committed < st.changelogOffset ? 0 : st.changelogOffset;
    if (committed === startOffset) return [];
    const handle = await fs.open(filePath, 'r');
    try {
      const len = committed - startOffset;
      const buf = Buffer.allocUnsafe(len);
      const { bytesRead } = await handle.read(buf, 0, len, startOffset);
      if (gen !== rootGeneration || disposed || projects.get(slug) !== st) return [];
      const chunk = buf.subarray(0, bytesRead).toString('utf8');
      const lastNewline = chunk.lastIndexOf('\n');
      if (lastNewline < 0) return [];
      const complete = chunk.slice(0, lastNewline);
      st.changelogOffset = startOffset + Buffer.byteLength(chunk.slice(0, lastNewline + 1), 'utf8');
      const parsed: HistoryRecord[] = [];
      for (const line of complete.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          parsed.push(JSON.parse(trimmed) as HistoryRecord);
        } catch {
          // Ignore malformed partial line
        }
      }
      return parsed;
    } finally {
      await handle.close();
    }
  }

  async function readMaxSavedRevision(slug: string, projectsRoot: string): Promise<number | null> {
    const filePath = path.join(projectsRoot, slug, 'saves.json');
    try {
      const raw = await fs.readFile(filePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed) || parsed.length === 0) return null;
      let max = -1;
      for (const item of parsed) {
        if (item && typeof item.revision === 'number' && item.revision > max) {
          max = item.revision;
        }
      }
      return max >= 0 ? max : null;
    } catch {
      return null;
    }
  }

  async function readLatestRender(slug: string): Promise<RenderManifest | null> {
    const filePath = path.join(config.renderRoot, slug, 'latest.json');
    try {
      const raw = await fs.readFile(filePath, 'utf8');
      const parsed = JSON.parse(raw) as RenderManifest;
      if (parsed && typeof parsed.revision === 'number') return parsed;
      return null;
    } catch {
      return null;
    }
  }

  async function scanAsks(slug: string, st: WatchedProjectState, baseline: boolean, projectsRoot: string, gen: number): Promise<void> {
    const file = path.join(projectsRoot, slug, 'asks.json');
    let raw: string;
    try { raw = await fs.readFile(file, 'utf8'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
    if (gen !== rootGeneration || disposed || projects.get(slug) !== st) return;
    if (raw === st.asksSignature) return;
    const state = JSON.parse(raw) as { asks: Array<{ id: string }> };
    for (const ask of state.asks) {
      if (!baseline && !st.seenAskIds.has(ask.id)) emitRelayed({ type: 'ask_created', project: slug, askId: ask.id });
      st.seenAskIds.add(ask.id);
    }
    st.asksSignature = raw;
    if (!baseline) emitRelayed({ type: 'asks_changed', project: slug });
  }

  async function initBaseline(slug: string, st: WatchedProjectState, projectsRoot: string, gen: number): Promise<void> {
    let head;
    try {
      head = await readProjectHead(path.join(projectsRoot, slug));
    } catch {
      // Project does not exist in the current projectsRoot yet; retry on next poll/watch.
      return;
    }
    if (gen !== rootGeneration || disposed || projects.get(slug) !== st) return;
    st.changelogOffset = head.historyLen;
    st.historyStem = head.history ?? 'changelog';
    const localSet = localEntries.get(slug);
    if (localSet) {
      for (const id of localSet) addBounded(st.seenEntryIds, id);
    }
    const maxSaved = await readMaxSavedRevision(slug, projectsRoot);
    if (gen !== rootGeneration || disposed || projects.get(slug) !== st) return;
    st.seenSavedRev = Math.max(st.seenSavedRev, maxSaved ?? -1, localSavedRev.get(slug) ?? -1);
    const latest = await readLatestRender(slug);
    if (gen !== rootGeneration || disposed || projects.get(slug) !== st) return;
    if (latest) {
      st.seenRenderRev = Math.max(st.seenRenderRev, latest.revision);
      st.seenRenderKey = `${latest.revision}:${latest.renderedAt ?? ''}`;
    } else if (localRenderKey.has(slug)) {
      st.seenRenderKey = localRenderKey.get(slug)!;
    }
    await scanAsks(slug, st, true, projectsRoot, gen);
    if (gen !== rootGeneration || disposed || projects.get(slug) !== st) return;
    st.initialized = true;
  }

  async function scanProject(slug: string): Promise<void> {
    const st = projects.get(slug);
    if (!st || disposed) return;
    if (st.scanning) {
      st.rescanQueued = true;
      return;
    }
    const gen = rootGeneration;
    const projectsRoot = config.projectsRoot;
    st.scanning = true;
    let run: Promise<void> | null = null;
    run = (async () => {
      try {
        if (!st.initialized) {
          await initBaseline(slug, st, projectsRoot, gen);
          return;
        }

        await scanAsks(slug, st, false, projectsRoot, gen);
        if (gen !== rootGeneration || disposed || projects.get(slug) !== st) return;
        const newEntries = await readChangelogSlice(slug, st, projectsRoot, gen);
        if (gen !== rootGeneration || disposed || projects.get(slug) !== st) return;
        const localSet = localEntries.get(slug);
        for (const entry of newEntries) {
          if (gen !== rootGeneration || disposed || projects.get(slug) !== st) return;
          if (!entry.entryId) continue;
          if (st.seenEntryIds.has(entry.entryId) || localSet?.has(entry.entryId)) {
            addBounded(st.seenEntryIds, entry.entryId);
            continue;
          }
          addBounded(st.seenEntryIds, entry.entryId);
          const diff = entry.diff ?? { added: [], updated: [], removed: [] };
          let patches;
          try {
            const projectDir = path.join(projectsRoot, slug);
            const payload = await withProjectFileLock(projectDir, () => readUndo(projectDir, entry.revision, config.undoRetention ?? 200), { slug });
            if (payload?.entryId === entry.entryId) patches = payload.patches;
          } catch { /* Missing or expired payload makes the client refresh. */ }
          if (gen !== rootGeneration || disposed || projects.get(slug) !== st) return;
          emitRelayed({
            type: 'ops_applied',
            project: slug,
            revision: entry.revision,
            entryId: entry.entryId,
            actor: entry.actor ?? { kind: 'agent' },
            diff,
            ...(patches ? { patches } : {}),
            ...(typeof entry.summary === 'string' && entry.summary.trim() ? { summary: entry.summary.trim() } : {}),
          });
          for (const id of diff.added) {
            if (id.startsWith('ask')) {
              emitRelayed({ type: 'ask_created', project: slug, askId: id });
            }
          }
        }

        const maxSaved = await readMaxSavedRevision(slug, projectsRoot);
        if (gen !== rootGeneration || disposed || projects.get(slug) !== st) return;
        const localSaved = localSavedRev.get(slug) ?? -1;
        if (maxSaved !== null && maxSaved > st.seenSavedRev && maxSaved > localSaved) {
          st.seenSavedRev = maxSaved;
          emitRelayed({ type: 'project_saved', project: slug, revision: maxSaved });
        } else if (maxSaved !== null && maxSaved > st.seenSavedRev) {
          st.seenSavedRev = maxSaved;
        }

        const latest = await readLatestRender(slug);
        if (gen !== rootGeneration || disposed || projects.get(slug) !== st) return;
        if (latest) {
          const key = `${latest.revision}:${latest.renderedAt ?? ''}`;
          if (key !== st.seenRenderKey && key !== localRenderKey.get(slug) && latest.revision >= st.seenRenderRev) {
            st.seenRenderRev = latest.revision;
            st.seenRenderKey = key;
            emitRelayed({
              type: 'render_done',
              project: slug,
              revision: latest.revision,
              latest,
            });
          } else {
            st.seenRenderRev = Math.max(st.seenRenderRev, latest.revision);
            st.seenRenderKey = key;
          }
        }
      } finally {
        st.scanning = false;
        if (st.inFlightScan === run) st.inFlightScan = null;
        if (st.rescanQueued && !disposed && projects.get(slug) === st) {
          st.rescanQueued = false;
          void scanProject(slug);
        }
      }
    })();
    st.inFlightScan = run;
    await run;
  }

  function scheduleScan(slug: string): void {
    const st = projects.get(slug);
    if (!st || disposed) return;
    if (st.debounceTimer) return;
    st.debounceTimer = setTimeout(() => {
      st.debounceTimer = null;
      void scanProject(slug);
    }, 40);
    if (typeof st.debounceTimer.unref === 'function') st.debounceTimer.unref();
  }

  function attachWatchers(slug: string, st: WatchedProjectState): void {
    const targets = [
      path.join(config.projectsRoot, slug),
      path.join(config.renderRoot, slug),
    ];
    for (const dirPath of targets) {
      try {
        if (!fsSync.existsSync(dirPath)) continue;
        const watcher = fsSync.watch(dirPath, () => {
          scheduleScan(slug);
        });
        watcher.on('error', () => {
          // Poll fallback covers watcher errors.
        });
        if (typeof watcher.unref === 'function') watcher.unref();
        st.watchers.push(watcher);
      } catch {
        // Poll fallback covers unavailable fs.watch.
      }
    }
  }

  function teardownProject(slug: string, st: WatchedProjectState): void {
    if (st.debounceTimer) {
      clearTimeout(st.debounceTimer);
      st.debounceTimer = null;
    }
    if (st.pollTimer) {
      clearInterval(st.pollTimer);
      st.pollTimer = null;
    }
    for (const w of st.watchers) {
      try {
        w.close();
      } catch {
        // ignore
      }
    }
    st.watchers = [];
    projects.delete(slug);
  }

  return {
    retain(project: string): () => void {
      if (disposed || !project) return () => {};
      let st = projects.get(project);
      if (!st) {
        st = {
          refCount: 0,
          initialized: false,
          scanning: false,
          inFlightScan: null,
          rescanQueued: false,
          changelogOffset: 0,
          historyStem: 'changelog',
          seenEntryIds: new Set<string>(),
          seenAskIds: new Set<string>(),
          asksSignature: '',
          seenSavedRev: -1,
          seenRenderRev: -1,
          seenRenderKey: '',
          watchers: [],
          pollTimer: null,
          debounceTimer: null,
        };
        projects.set(project, st);
        void scanProject(project);
        attachWatchers(project, st);
        st.pollTimer = setInterval(() => {
          if (st!.watchers.length < 2) {
            // Pick up newly created render/project directories once they appear.
            for (const w of st!.watchers) {
              try {
                w.close();
              } catch {
                // ignore
              }
            }
            st!.watchers = [];
            attachWatchers(project, st!);
          }
          void scanProject(project);
        }, pollIntervalMs);
        if (typeof st.pollTimer.unref === 'function') st.pollTimer.unref();
      }
      st.refCount += 1;

      let released = false;
      return () => {
        if (released) return;
        released = true;
        const cur = projects.get(project);
        if (!cur) return;
        cur.refCount -= 1;
        if (cur.refCount <= 0) {
          teardownProject(project, cur);
        }
      };
    },

    async scanNow(project: string): Promise<void> {
      const st = projects.get(project);
      if (st?.inFlightScan) {
        await st.inFlightScan;
      }
      await scanProject(project);
    },

    resetProjectsRoot(): void {
      if (disposed) return;
      rootGeneration += 1;
      localEntries.clear();
      localSavedRev.clear();
      localRenderKey.clear();
      for (const [slug, st] of projects.entries()) {
        if (st.debounceTimer) {
          clearTimeout(st.debounceTimer);
          st.debounceTimer = null;
        }
        for (const w of st.watchers) {
          try {
            w.close();
          } catch {
            // ignore
          }
        }
        st.watchers = [];
        st.initialized = false;
        st.changelogOffset = 0;
        st.historyStem = 'changelog';
        st.seenEntryIds.clear();
        st.seenAskIds.clear();
        st.asksSignature = '';
        st.seenSavedRev = -1;
        st.seenRenderRev = -1;
        st.seenRenderKey = '';
        attachWatchers(slug, st);
        if (st.scanning) {
          st.rescanQueued = true;
        } else {
          void scanProject(slug);
        }
      }
    },

    dispose(): void {
      disposed = true;
      unsubLocal();
      for (const [slug, st] of [...projects.entries()]) {
        teardownProject(slug, st);
      }
    },
  };
}

export function createSseResponse(
  events: InternalEventBus,
  projectFilter?: string,
  heartbeatMs = 15_000,
  onConnect?: () => () => void,
): Response {
  const encoder = new TextEncoder();
  let cleanup: (() => void) | undefined;

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;

      const safeEnqueue = (chunk: string) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(chunk));
        } catch {
          closeStream();
        }
      };

      const closeStream = () => {
        if (closed) return;
        closed = true;
        cleanup?.();
        cleanup = undefined;
      };

      const releaseWatch = onConnect ? onConnect() : undefined;

      const unsub = events.onAny((event) => {
        if (projectFilter && event.project !== projectFilter) return;
        safeEnqueue(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      });

      const timer = heartbeatMs > 0 ? setInterval(() => {
        safeEnqueue(': heartbeat\n\n');
      }, heartbeatMs) : undefined;
      if (timer && typeof timer.unref === 'function') timer.unref();

      cleanup = () => {
        unsub();
        if (timer) clearInterval(timer);
        releaseWatch?.();
      };

      // Flush SSE headers immediately so clients resolve fetch()/EventSource open without waiting.
      safeEnqueue(': connected\n\n');
    },
    cancel() {
      cleanup?.();
      cleanup = undefined;
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    },
  });
}
