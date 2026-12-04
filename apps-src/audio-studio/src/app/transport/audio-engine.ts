/**
 * Thin Web Audio adapter with injectable AudioContextLike for unit tests.
 *
 * Zero-start-lag & gapless guarantees (CONTRACT §14.3, §14.8):
 * - Rendered mixes are progressively warmed as media streams; Play does not wait for a full WAV decode.
 * - Cached mixes and stems schedule via AudioBufferSourceNode.start(ctx.currentTime + scheduleAheadSec, offset)
 *   where scheduleAheadSec <= 0.010 (default 0.005s = 5 ms) on a resumed AudioContext.
 * - Loop wrap is sample-accurate via loop/loopStart/loopEnd with no restart.
 * - A/B switch stops old source and starts new source at the same ctx.currentTime + scheduleAheadSec
 *   and same offset for a gapless switch.
 */

import { LRUCache } from 'lru-cache';

export interface AudioBufferLike {
  readonly duration: number;
  readonly sampleRate: number;
  readonly numberOfChannels: number;
  readonly length: number;
}

export interface AudioParamLike {
  value: number;
  setValueAtTime?: (value: number, startTime: number) => void;
  linearRampToValueAtTime?: (value: number, endTime: number) => void;
}

export interface GainNodeLike {
  readonly gain: AudioParamLike;
  connect(destination: unknown): void;
  disconnect?(): void;
}

export interface AudioBufferSourceNodeLike {
  buffer: AudioBufferLike | null;
  loop: boolean;
  loopStart: number;
  loopEnd: number;
  onended: (() => void) | null;
  connect(destination: unknown): void;
  disconnect?(): void;
  start(when?: number, offset?: number, duration?: number): void;
  stop(when?: number): void;
}

export interface AudioContextLike {
  readonly currentTime: number;
  readonly state: 'suspended' | 'running' | 'closed' | string;
  readonly destination: unknown;
  resume(): Promise<void>;
  close?(): Promise<void>;
  decodeAudioData(audioData: ArrayBuffer): Promise<AudioBufferLike>;
  createBufferSource(): AudioBufferSourceNodeLike;
  createGain(): GainNodeLike;
}

export interface AudioStreamElementLike {
  src: string;
  preload: string;
  currentTime: number;
  duration: number;
  volume: number;
  loop: boolean;
  onended: (() => void) | null;
  ontimeupdate?: (() => void) | null;
  play(): Promise<void>;
  pause(): void;
  load(): void;
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<{
  ok: boolean;
  status: number;
  arrayBuffer(): Promise<ArrayBuffer>;
}>;

export interface AudioEngineOptions {
  createAudioContext?: () => AudioContextLike | null;
  createAudioStreamElement?: () => AudioStreamElementLike | null;
  fetcher?: FetchLike;
  /** Lead time in seconds for sample-accurate start scheduling (must be <= 0.010). */
  scheduleAheadSec?: number;
  /** Maximum retained decoded bytes, excluding pinned and playing sources. */
  maxCacheBytes?: number;
  maxStreamElements?: number;
}

export interface StartMixParams {
  url: string;
  offsetSec: number;
  loopOn: boolean;
  loopStartSec?: number;
  loopEndSec?: number;
  onEnded?: () => void;
}

export interface StemPlayEntry {
  laneId: string;
  url: string;
  audible: boolean;
}

export interface StartStemsParams {
  stems: StemPlayEntry[];
  offsetSec: number;
  loopOn: boolean;
  loopStartSec?: number;
  loopEndSec?: number;
  onEnded?: () => void;
}

export interface StartAuditionParams {
  url: string;
  startSec?: number;
  endSec?: number;
  loop?: boolean;
  onEnded?: () => void;
}

interface ActivePlayback {
  mode: 'mix' | 'stems' | 'audition';
  nodes: AudioBufferSourceNodeLike[];
  gainsByLane: Map<string, GainNodeLike>;
  scheduledStartTime: number;
  startOffsetSec: number;
  durationSec: number;
  loopOn: boolean;
  loopStartSec: number;
  loopEndSec: number;
  urls: string[];
  media?: AudioStreamElementLike;
}

function defaultCreateAudioContext(): AudioContextLike | null {
  if (typeof window === 'undefined') return null;
  const Ctor =
    window.AudioContext ??
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctor) return null;
  try {
    return new Ctor() as unknown as AudioContextLike;
  } catch {
    return null;
  }
}

function defaultCreateAudioStreamElement(): AudioStreamElementLike | null {
  if (typeof Audio === 'undefined') return null;
  try {
    return new Audio() as unknown as AudioStreamElementLike;
  } catch {
    return null;
  }
}

export const DEFAULT_SCHEDULE_AHEAD_SEC = 0.005; // 5 ms (<= 10 ms budget)

export class WebAudioEngine {
  private readonly createAudioContext: () => AudioContextLike | null;
  private readonly createAudioStreamElement: () => AudioStreamElementLike | null;
  private readonly fetcher: FetchLike;
  private readonly scheduleAheadSec: number;
  private readonly maxCacheBytes: number;
  private readonly maxStreamElements: number;
  private pinned = new Set<string>();

  private ctx: AudioContextLike | null = null;
  // Protection can temporarily exceed the budget; eviction skips the active and selected sources.
  private readonly bufferCache = new LRUCache<string, AudioBufferLike>({ maxSize: Number.MAX_SAFE_INTEGER,
    sizeCalculation: (buffer) => Math.max(1, buffer.length * buffer.numberOfChannels * 4) });
  private readonly inflightDecodes = new Map<string, Promise<AudioBufferLike | null>>();
  private readonly streamElements = new LRUCache<string, AudioStreamElementLike>({ maxSize: Number.MAX_SAFE_INTEGER, sizeCalculation: () => 1 });
  private active: ActivePlayback | null = null;
  private disposed = false;

  constructor(options: AudioEngineOptions = {}) {
    this.createAudioContext = options.createAudioContext ?? defaultCreateAudioContext;
    this.createAudioStreamElement = options.createAudioStreamElement ?? defaultCreateAudioStreamElement;
    this.fetcher = options.fetcher ?? ((input, init) => fetch(input, init));
    this.maxCacheBytes = Math.max(0, options.maxCacheBytes ?? 256 * 1024 * 1024);
    this.maxStreamElements = Math.max(0, options.maxStreamElements ?? 16);
    this.scheduleAheadSec = Math.min(0.01, Math.max(0, options.scheduleAheadSec ?? DEFAULT_SCHEDULE_AHEAD_SEC));
  }

  private key(url: string): string {
    try {
      return new URL(url, typeof document === 'undefined' ? 'http://localhost/' : document.baseURI).href;
    } catch { return url; }
  }

  /** Keep selected comparison sources warm even when the cache is under pressure. */
  setPinnedSources(urls: readonly string[]): void {
    this.pinned = new Set(urls.map((url) => this.key(url)));
    this.evict();
  }

  private isProtected(key: string): boolean {
    return this.pinned.has(key) || Boolean(this.active?.urls.some((url) => this.key(url) === key));
  }

  private touch<T extends {}>(cache: LRUCache<string, T>, key: string): T | undefined {
    return cache.get(key);
  }

  private release(media: AudioStreamElementLike): void {
    media.onended = null;
    media.ontimeupdate = null;
    try { media.pause(); } catch { /* Already stopped. */ }
    media.src = '';
    try { media.load(); } catch { /* Already released. */ }
  }

  private evict(): void {
    // lru-cache cannot exclude pinned entries from automatic eviction, so select its oldest unprotected keys.
    for (const key of Array.from(this.bufferCache.rkeys())) {
      if (this.bufferCache.calculatedSize <= this.maxCacheBytes) break;
      if (!this.isProtected(key)) this.bufferCache.delete(key);
    }
    for (const key of Array.from(this.streamElements.rkeys())) {
      if (this.streamElements.size <= this.maxStreamElements) break;
      if (this.isProtected(key)) continue;
      const media = this.streamElements.peek(key);
      this.streamElements.delete(key);
      if (media) this.release(media);
    }
  }

  getContext(): AudioContextLike | null {
    if (this.disposed) return null;
    if (!this.ctx) {
      this.ctx = this.createAudioContext();
    }
    return this.ctx;
  }

  /**
   * Warm and resume the AudioContext (call on first user gesture so Play starts with zero resume delay).
   */
  async ensureResumed(): Promise<AudioContextLike | null> {
    const ctx = this.getContext();
    if (!ctx) return null;
    if (ctx.state === 'suspended') {
      try {
        await ctx.resume();
      } catch {
        // Ignore resume failure outside user gesture.
      }
    }
    return ctx;
  }

  hasCached(url: string): boolean {
    return this.bufferCache.has(this.key(url));
  }

  hasPreparedStream(url: string): boolean {
    return this.streamElements.has(this.key(url));
  }

  getCached(url: string): AudioBufferLike | undefined {
    return this.touch(this.bufferCache, this.key(url));
  }

  /** Begin progressive media loading without decoding the entire mix into memory. */
  prepareStream(url: string): boolean {
    if (this.disposed) return false;
    const key = this.key(url);
    if (this.touch(this.streamElements, key)) return true;
    const media = this.createAudioStreamElement();
    if (!media) return false;
    // Keep only metadata warm. Starting Play should fetch progressively instead
    // of making a background preload compete with the user's first audio.
    media.preload = 'metadata';
    media.src = url;
    this.streamElements.set(key, media);
    this.evict();
    try { media.load(); } catch { /* Playback can still load after play() */ }
    return this.streamElements.has(key);
  }

  /**
   * Fetch and decode an audio URL into an AudioBuffer ahead of Play.
   * Deduplicates concurrent loads for the same URL.
   */
  preload(url: string): Promise<AudioBufferLike | null> {
    const key = this.key(url);
    const cached = this.touch(this.bufferCache, key);
    if (cached) return Promise.resolve(cached);

    const existing = this.inflightDecodes.get(key);
    if (existing) return existing;

    const promise = (async () => {
      const ctx = this.getContext();
      if (!ctx) return null;
      try {
        const res = await this.fetcher(url);
        if (!res.ok) return null;
        const arrayBuf = await res.arrayBuffer();
        if (this.disposed) return null;
        const decoded = await ctx.decodeAudioData(arrayBuf.slice(0));
        if (this.disposed) return null;
        this.bufferCache.set(key, decoded);
        this.evict();
        return decoded;
      } catch {
        return null;
      } finally {
        this.inflightDecodes.delete(key);
      }
    })();

    this.inflightDecodes.set(key, promise);
    return promise;
  }

  async preloadMany(urls: string[]): Promise<boolean> {
    const results = await Promise.all(urls.map((u) => this.preload(u)));
    return results.every((b) => b !== null);
  }

  getMode(): 'idle' | 'mix' | 'stems' | 'audition' {
    return this.active?.mode ?? 'idle';
  }

  getActiveUrls(): readonly string[] {
    return this.active?.urls ?? [];
  }

  isUsingStream(): boolean {
    return Boolean(this.active?.media);
  }

  isPlaying(): boolean {
    return this.active !== null;
  }

  getCurrentPositionSec(): number {
    const act = this.active;
    const ctx = this.ctx;
    if (!act || (!ctx && !act.media)) return 0;

    if (act.media) return Math.max(0, act.media.currentTime || 0);
    if (!ctx) return 0;

    const elapsed = Math.max(0, ctx.currentTime - act.scheduledStartTime);
    const raw = act.startOffsetSec + elapsed;

    if (act.loopOn && act.loopEndSec > act.loopStartSec + 1e-6) {
      if (raw < act.loopEndSec) {
        return Math.max(0, raw);
      }
      const loopLen = act.loopEndSec - act.loopStartSec;
      return act.loopStartSec + ((raw - act.loopStartSec) % loopLen);
    }

    return Math.max(0, Math.min(act.durationSec, raw));
  }

  /**
   * Synchronously schedule playback when the buffer is already decoded and context is running
   * (zero-lag Play path), or await decode/resume only when not yet cached.
   */
  startMix(params: StartMixParams): Promise<boolean> {
    const ctx = this.getContext();
    const cached = this.touch(this.bufferCache, this.key(params.url));
    if (cached && ctx?.state === 'running') {
      this.scheduleSingleBuffer('mix', params.url, cached, params);
      return Promise.resolve(true);
    }

    if (!cached && this.prepareStream(params.url)) {
      return this.startStreamMix(params);
    }

    if (!ctx) return Promise.resolve(false);

    return (async () => {
      const resumed = await this.ensureResumed();
      if (!resumed || this.disposed) return false;
      const buf = cached ?? (await this.preload(params.url));
      if (!buf || this.disposed) return false;
      this.scheduleSingleBuffer('mix', params.url, buf, params);
      return true;
    })();
  }

  private async startStreamMix(params: StartMixParams): Promise<boolean> {
    const media = this.touch(this.streamElements, this.key(params.url));
    if (!media || this.disposed) return false;
    this.stopAt();
    media.onended = params.onEnded ?? null;
    media.loop = false;
    try {
      media.currentTime = Math.max(0, params.offsetSec);
    } catch {
      // Some media implementations defer seeks until metadata arrives.
    }
    if (params.loopOn && (params.loopEndSec ?? 0) > (params.loopStartSec ?? 0)) {
      const loopStartSec = params.loopStartSec ?? 0;
      const loopEndSec = params.loopEndSec!;
      media.ontimeupdate = () => {
        if (media.currentTime >= loopEndSec) {
          try { media.currentTime = loopStartSec; } catch { /* Metadata may not be ready yet. */ }
        }
      };
    } else {
      media.ontimeupdate = null;
    }
    this.active = {
      mode: 'mix',
      nodes: [],
      gainsByLane: new Map(),
      scheduledStartTime: 0,
      startOffsetSec: params.offsetSec,
      durationSec: Number.isFinite(media.duration) ? media.duration : Number.POSITIVE_INFINITY,
      loopOn: params.loopOn,
      loopStartSec: params.loopStartSec ?? 0,
      loopEndSec: params.loopEndSec ?? 0,
      urls: [params.url],
      media,
    };
    try {
      await media.play();
      return true;
    } catch {
      if (this.active?.media === media) this.active = null;
      return false;
    }
  }

  /**
   * Gapless A/B switch: stops old source at `switchAt = ctx.currentTime + scheduleAheadSec`
   * and starts the new buffer at the exact same `switchAt` and current playhead position.
   */
  switchMixGapless(params: Omit<StartMixParams, 'offsetSec'> & { fallbackOffsetSec?: number }): Promise<boolean> {
    const ctx = this.getContext();
    if (!ctx) return Promise.resolve(false);

    const offsetSec = this.active ? this.getCurrentPositionSec() : (params.fallbackOffsetSec ?? 0);
    const cached = this.touch(this.bufferCache, this.key(params.url));
    if (cached && ctx.state === 'running') {
      const switchAt = ctx.currentTime + this.scheduleAheadSec;
      this.scheduleSingleBuffer('mix', params.url, cached, { ...params, offsetSec }, switchAt);
      return Promise.resolve(true);
    }

    return (async () => {
      const resumed = await this.ensureResumed();
      if (!resumed || this.disposed) return false;
      const buf = cached ?? (await this.preload(params.url));
      if (!buf || this.disposed) return false;
      const pos = this.active ? this.getCurrentPositionSec() : offsetSec;
      const switchAt = resumed.currentTime + this.scheduleAheadSec;
      this.scheduleSingleBuffer('mix', params.url, buf, { ...params, offsetSec: pos }, switchAt);
      return true;
    })();
  }

  /** Swap a live render at its current playhead with a short crossfade. */
  async switchMixCrossfade(
    params: Omit<StartMixParams, 'offsetSec'> & { fallbackOffsetSec?: number; fadeSec?: number },
  ): Promise<boolean> {
    const ctx = await this.ensureResumed();
    if (!ctx || this.disposed) return false;
    const buffer = this.touch(this.bufferCache, this.key(params.url)) ?? (await this.preload(params.url));
    if (!buffer || this.disposed) return false;

    const previous = this.active;
    const requestedOffset = previous ? this.getCurrentPositionSec() : (params.fallbackOffsetSec ?? 0);
    const startAt = ctx.currentTime + this.scheduleAheadSec;
    const fadeSec = Math.min(0.03, Math.max(0, params.fadeSec ?? 0.02));
    const fadeEnd = startAt + fadeSec;
    const durationSec = Math.max(0, buffer.duration);
    const loopStartSec = Math.max(0, Math.min(durationSec, params.loopStartSec ?? 0));
    const loopEndSec = Math.max(loopStartSec, Math.min(durationSec, params.loopEndSec ?? durationSec));
    const loopValid = Boolean(params.loopOn && loopEndSec > loopStartSec + 1e-6);
    let offsetSec = Math.max(0, Math.min(durationSec, requestedOffset));
    if (loopValid && offsetSec >= loopEndSec - 1e-6) offsetSec = loopStartSec;

    const node = ctx.createBufferSource();
    const gain = ctx.createGain();
    node.buffer = buffer;
    node.loop = loopValid;
    if (loopValid) {
      node.loopStart = loopStartSec;
      node.loopEnd = loopEndSec;
    }
    gain.gain.setValueAtTime?.(0, startAt);
    if (gain.gain.linearRampToValueAtTime) gain.gain.linearRampToValueAtTime(1, fadeEnd);
    else gain.gain.setValueAtTime?.(1, fadeEnd);
    node.connect(gain);
    gain.connect(ctx.destination);

    if (previous) {
      previous.nodes.forEach((oldNode) => {
        oldNode.onended = null;
        try { oldNode.stop(fadeEnd); } catch { /* Node may already have stopped. */ }
      });
      for (const [key, oldGain] of previous.gainsByLane) {
        if (key === 'mix') {
          oldGain.gain.setValueAtTime?.(oldGain.gain.value, startAt);
          if (oldGain.gain.linearRampToValueAtTime) oldGain.gain.linearRampToValueAtTime(0, fadeEnd);
          else oldGain.gain.setValueAtTime?.(0, fadeEnd);
        } else {
          oldGain.gain.setValueAtTime?.(0, fadeEnd);
        }
      }
      if (previous.media) this.fadeOutMedia(previous.media, fadeSec);
      if (previous.media) previous.media.onended = null;
    }

    const playback: ActivePlayback = {
      mode: 'mix',
      nodes: [node],
      gainsByLane: new Map([['mix', gain]]),
      scheduledStartTime: startAt,
      startOffsetSec: offsetSec,
      durationSec,
      loopOn: loopValid,
      loopStartSec: loopValid ? loopStartSec : 0,
      loopEndSec: loopValid ? loopEndSec : durationSec,
      urls: [params.url],
    };
    this.active = playback;
    node.onended = () => {
      if (this.active === playback) {
        this.active = null;
        this.evict();
        params.onEnded?.();
      }
    };
    node.start(startAt, offsetSec);
    return true;
  }

  private fadeOutMedia(media: AudioStreamElementLike, fadeSec: number): void {
    const startVolume = media.volume;
    const startedAt = performance.now();
    const tick = () => {
      const progress = Math.min(1, (performance.now() - startedAt) / Math.max(1, fadeSec * 1000));
      media.volume = startVolume * (1 - progress);
      if (progress < 1) setTimeout(tick, 4);
      else {
        media.onended = null;
        media.ontimeupdate = null;
        media.pause();
      }
    };
    setTimeout(tick, 0);
  }

  /**
   * Client-side stem summing for Monitor solo/mute (CONTRACT §14.8).
   * Starts all stems simultaneously at the exact same `startAt` with per-lane GainNodes.
   */
  startStems(params: StartStemsParams): Promise<boolean> {
    const ctx = this.getContext();
    if (!ctx || params.stems.length === 0) return Promise.resolve(false);

    const allCached = params.stems.every((s) => this.bufferCache.has(this.key(s.url)));
    if (allCached && ctx.state === 'running') {
      const buffers = params.stems.map((s) => ({ entry: s, buffer: this.touch(this.bufferCache, this.key(s.url))! }));
      this.scheduleStems(buffers, params);
      return Promise.resolve(true);
    }

    return (async () => {
      const resumed = await this.ensureResumed();
      if (!resumed || this.disposed) return false;
      const loaded = await Promise.all(
        params.stems.map(async (entry) => ({
          entry,
          buffer: await this.preload(entry.url),
        })),
      );
      if (this.disposed) return false;
      const valid = loaded.filter((item): item is { entry: StemPlayEntry; buffer: AudioBufferLike } => item.buffer !== null);
      if (valid.length === 0) return false;
      this.scheduleStems(valid, params);
      return true;
    })();
  }

  /**
   * Instant, gapless monitor S/M gain update while stems are already playing.
   */
  updateStemGains(audibleByLaneId: Record<string, boolean>): boolean {
    if (!this.active || this.active.mode !== 'stems' || !this.ctx) return false;
    const now = this.ctx.currentTime;
    for (const [laneId, gainNode] of this.active.gainsByLane.entries()) {
      const target = audibleByLaneId[laneId] ? 1 : 0;
      if (typeof gainNode.gain.setValueAtTime === 'function') {
        gainNode.gain.setValueAtTime(target, now);
      } else {
        gainNode.gain.value = target;
      }
    }
    return true;
  }

  /**
   * Update loop bounds on currently playing project source(s) without restarting when possible.
   */
  updateLoop(loopOn: boolean, loopStartSec: number, loopEndSec: number): void {
    const act = this.active;
    if (!act || act.mode === 'audition') return;
    const valid = loopOn && loopEndSec > loopStartSec + 1e-6;
    const clampedStart = Math.max(0, Math.min(act.durationSec, loopStartSec));
    const clampedEnd = Math.max(clampedStart, Math.min(act.durationSec, loopEndSec));
    for (const node of act.nodes) {
      node.loop = valid;
      if (valid) {
        node.loopStart = clampedStart;
        node.loopEnd = clampedEnd;
      }
    }
    act.loopOn = valid;
    act.loopStartSec = valid ? clampedStart : 0;
    act.loopEndSec = valid ? clampedEnd : act.durationSec;
    if (act.media) {
      act.media.ontimeupdate = valid
        ? () => {
            if (act.media && act.media.currentTime >= clampedEnd) {
              try { act.media.currentTime = clampedStart; } catch { /* Metadata may not be ready yet. */ }
            }
          }
        : null;
    }
  }

  /**
   * Audition a sample, slice, or region independently of project playhead.
   */
  startAudition(params: StartAuditionParams): Promise<boolean> {
    const ctx = this.getContext();
    if (!ctx) return Promise.resolve(false);

    const runWithBuffer = (buf: AudioBufferLike, activeCtx: AudioContextLike) => {
      const startAt = activeCtx.currentTime + this.scheduleAheadSec;
      this.stopAt(startAt);

      const dur = Math.max(0, buf.duration);
      const startSec = Math.max(0, Math.min(dur, params.startSec ?? 0));
      const endSec = Math.max(startSec, Math.min(dur, params.endSec ?? dur));
      const regionLen = Math.max(0, endSec - startSec);
      const loopOn = Boolean(params.loop && regionLen > 1e-6);

      const node = activeCtx.createBufferSource();
      node.buffer = buf;
      if (loopOn) {
        node.loop = true;
        node.loopStart = startSec;
        node.loopEnd = endSec;
      } else {
        node.loop = false;
      }
      node.connect(activeCtx.destination);

      const playback: ActivePlayback = {
        mode: 'audition',
        nodes: [node],
        gainsByLane: new Map(),
        scheduledStartTime: startAt,
        startOffsetSec: startSec,
        durationSec: endSec,
        loopOn,
        loopStartSec: startSec,
        loopEndSec: endSec,
        urls: [params.url],
      };
      this.active = playback;

      node.onended = () => {
        if (this.active === playback) {
          this.active = null;
          this.evict();
          params.onEnded?.();
        }
      };

      if (loopOn) {
        node.start(startAt, startSec);
      } else if (params.endSec !== undefined && regionLen > 0) {
        node.start(startAt, startSec, regionLen);
      } else {
        node.start(startAt, startSec);
      }
    };

    const cached = this.touch(this.bufferCache, this.key(params.url));
    if (cached && ctx.state === 'running') {
      runWithBuffer(cached, ctx);
      return Promise.resolve(true);
    }

    return (async () => {
      const resumed = await this.ensureResumed();
      if (!resumed || this.disposed) return false;
      const buf = cached ?? (await this.preload(params.url));
      if (!buf || this.disposed) return false;
      runWithBuffer(buf, resumed);
      return true;
    })();
  }

  stop(): void {
    this.stopAt(undefined);
    this.evict();
  }

  private stopAt(when?: number): void {
    const prev = this.active;
    this.active = null;
    if (!prev) return;
    if (prev.media) {
      prev.media.onended = null;
      prev.media.ontimeupdate = null;
      try { prev.media.pause(); } catch { /* Media may already be stopped. */ }
    }
    for (const node of prev.nodes) {
      node.onended = null;
      try {
        if (when !== undefined) {
          node.stop(when);
        } else {
          node.stop();
        }
      } catch {
        // Node may already have stopped.
      }
    }
  }

  private scheduleSingleBuffer(
    mode: 'mix',
    url: string,
    buf: AudioBufferLike,
    params: StartMixParams,
    explicitStartAt?: number,
  ): void {
    const ctx = this.ctx!;
    const startAt = explicitStartAt ?? ctx.currentTime + this.scheduleAheadSec;
    this.stopAt(explicitStartAt);

    const dur = Math.max(0, buf.duration);
    const loopStartSec = Math.max(0, Math.min(dur, params.loopStartSec ?? 0));
    const loopEndSec = Math.max(loopStartSec, Math.min(dur, params.loopEndSec ?? dur));
    const loopValid = Boolean(params.loopOn && loopEndSec > loopStartSec + 1e-6);

    let offsetSec = Math.max(0, Math.min(dur, params.offsetSec));
    if (loopValid && offsetSec >= loopEndSec - 1e-6) {
      offsetSec = loopStartSec;
    }

    const node = ctx.createBufferSource();
    node.buffer = buf;
    node.loop = loopValid;
    if (loopValid) {
      node.loopStart = loopStartSec;
      node.loopEnd = loopEndSec;
    }
    const gain = ctx.createGain();
    node.connect(gain);
    gain.connect(ctx.destination);

    const playback: ActivePlayback = {
      mode,
      nodes: [node],
      gainsByLane: new Map([['mix', gain]]),
      scheduledStartTime: startAt,
      startOffsetSec: offsetSec,
      durationSec: dur,
      loopOn: loopValid,
      loopStartSec: loopValid ? loopStartSec : 0,
      loopEndSec: loopValid ? loopEndSec : dur,
      urls: [url],
    };
    this.active = playback;

    node.onended = () => {
      if (this.active === playback) {
        this.active = null;
        this.evict();
        params.onEnded?.();
      }
    };

    node.start(startAt, offsetSec);
  }

  private scheduleStems(
    loaded: Array<{ entry: StemPlayEntry; buffer: AudioBufferLike }>,
    params: StartStemsParams,
  ): void {
    const ctx = this.ctx!;
    const startAt = ctx.currentTime + this.scheduleAheadSec;
    this.stopAt(startAt);

    const dur = Math.max(...loaded.map((l) => l.buffer.duration), 0);
    const loopStartSec = Math.max(0, Math.min(dur, params.loopStartSec ?? 0));
    const loopEndSec = Math.max(loopStartSec, Math.min(dur, params.loopEndSec ?? dur));
    const loopValid = Boolean(params.loopOn && loopEndSec > loopStartSec + 1e-6);

    let offsetSec = Math.max(0, Math.min(dur, params.offsetSec));
    if (loopValid && offsetSec >= loopEndSec - 1e-6) {
      offsetSec = loopStartSec;
    }

    const nodes: AudioBufferSourceNodeLike[] = [];
    const gainsByLane = new Map<string, GainNodeLike>();

    const playback: ActivePlayback = {
      mode: 'stems',
      nodes,
      gainsByLane,
      scheduledStartTime: startAt,
      startOffsetSec: offsetSec,
      durationSec: dur,
      loopOn: loopValid,
      loopStartSec: loopValid ? loopStartSec : 0,
      loopEndSec: loopValid ? loopEndSec : dur,
      urls: loaded.map((l) => l.entry.url),
    };
    this.active = playback;

    for (let i = 0; i < loaded.length; i++) {
      const { entry, buffer } = loaded[i];
      const node = ctx.createBufferSource();
      const gain = ctx.createGain();
      gain.gain.value = entry.audible ? 1 : 0;
      node.buffer = buffer;
      node.loop = loopValid;
      if (loopValid) {
        node.loopStart = loopStartSec;
        node.loopEnd = loopEndSec;
      }
      node.connect(gain);
      gain.connect(ctx.destination);
      nodes.push(node);
      gainsByLane.set(entry.laneId, gain);

      if (i === 0) {
        node.onended = () => {
          if (this.active === playback) {
            this.active = null;
            this.evict();
            params.onEnded?.();
          }
        };
      }
    }

    for (const node of nodes) {
      node.start(startAt, offsetSec);
    }
  }

  clearCache(): void {
    this.bufferCache.clear();
    for (const media of this.streamElements.values()) this.release(media);
    this.streamElements.clear();
  }

  dispose(): void {
    this.disposed = true;
    this.stop();
    this.clearCache();
    this.inflightDecodes.clear();
    if (this.ctx?.close) {
      void this.ctx.close().catch(() => {});
    }
    this.ctx = null;
  }
}
