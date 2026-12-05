import { describe, expect, it, vi } from 'vitest';
import {
  WebAudioEngine,
  type AudioBufferLike,
  type AudioBufferSourceNodeLike,
  type AudioContextLike,
  type FetchLike,
  type GainNodeLike,
  type AudioStreamElementLike,
} from './audio-engine';

interface FakeSourceRecord {
  node: AudioBufferSourceNodeLike;
  starts: Array<{ when?: number; offset?: number; duration?: number }>;
  stops: Array<{ when?: number }>;
  connectedTo: unknown[];
}

interface FakeGainRecord {
  node: GainNodeLike;
  setValueCalls: Array<{ value: number; time: number }>;
  rampCalls: Array<{ value: number; time: number }>;
}

function createFakeAudioContext(initialState: 'running' | 'suspended' = 'running') {
  let currentTime = 1.0;
  let state: string = initialState;
  const sources: FakeSourceRecord[] = [];
  const gains: FakeGainRecord[] = [];
  const decodeCalls: number[] = [];
  const resumeSpy = vi.fn(async () => {
    state = 'running';
  });

  const ctx: AudioContextLike = {
    get currentTime() {
      return currentTime;
    },
    get state() {
      return state;
    },
    destination: { kind: 'destination' },
    resume: resumeSpy,
    async decodeAudioData(audioData: ArrayBuffer): Promise<AudioBufferLike> {
      decodeCalls.push(audioData.byteLength);
      const duration = Math.max(1, audioData.byteLength / 100);
      return {
        duration,
        sampleRate: 48000,
        numberOfChannels: 2,
        length: Math.round(duration * 48000),
      };
    },
    createBufferSource(): AudioBufferSourceNodeLike {
      const rec: FakeSourceRecord = {
        node: null as unknown as AudioBufferSourceNodeLike,
        starts: [],
        stops: [],
        connectedTo: [],
      };
      const node: AudioBufferSourceNodeLike = {
        buffer: null,
        loop: false,
        loopStart: 0,
        loopEnd: 0,
        onended: null,
        connect(dest) {
          rec.connectedTo.push(dest);
        },
        start(when, offset, duration) {
          rec.starts.push({ when, offset, duration });
        },
        stop(when) {
          rec.stops.push({ when });
        },
      };
      rec.node = node;
      sources.push(rec);
      return node;
    },
    createGain(): GainNodeLike {
      const rec: FakeGainRecord = {
        node: null as unknown as GainNodeLike,
        setValueCalls: [],
        rampCalls: [],
      };
      let val = 1;
      const node: GainNodeLike = {
        gain: {
          get value() {
            return val;
          },
          set value(v: number) {
            val = v;
          },
          setValueAtTime(v: number, t: number) {
            val = v;
            rec.setValueCalls.push({ value: v, time: t });
          },
          linearRampToValueAtTime(v: number, t: number) {
            val = v;
            rec.rampCalls.push({ value: v, time: t });
          },
        },
        connect() {},
      };
      rec.node = node;
      gains.push(rec);
      return node;
    },
  };

  return {
    ctx,
    sources,
    gains,
    decodeCalls,
    resumeSpy,
    advanceTime(deltaSec: number) {
      currentTime += deltaSec;
    },
    setTime(t: number) {
      currentTime = t;
    },
  };
}

function makeFakeFetcher(byteLengthByUrl: Record<string, number>): {
  fetcher: FetchLike;
  urlsFetched: string[];
} {
  const urlsFetched: string[] = [];
  const fetcher: FetchLike = async (input) => {
    urlsFetched.push(input);
    const len = byteLengthByUrl[input];
    if (len === undefined) {
      return {
        ok: false,
        status: 404,
        async arrayBuffer() {
          return new ArrayBuffer(0);
        },
      };
    }
    return {
      ok: true,
      status: 200,
      async arrayBuffer() {
        return new ArrayBuffer(len);
      },
    };
  };
  return { fetcher, urlsFetched };
}

describe('WebAudioEngine (decode-before-play, <=10ms scheduling, gapless loop, stems, A/B)', () => {
  it('bounds decoded cache by bytes, retaining selected and playing sources', async () => {
    const fake = createFakeAudioContext();
    const { fetcher, urlsFetched } = makeFakeFetcher({ '/a': 100, '/b': 100, '/c': 100, '/d': 100 });
    const engine = new WebAudioEngine({ createAudioContext: () => fake.ctx, fetcher, maxCacheBytes: 2 * 48000 * 2 * 4 });
    engine.setPinnedSources(['/a']);
    await engine.preload('/a');
    await engine.preload('/b');
    await engine.startMix({ url: '/b', offsetSec: 0, loopOn: false });
    await engine.preload('/c');
    expect(engine.hasCached('/a')).toBe(true);
    expect(engine.hasCached('/b')).toBe(true);
    expect(engine.hasCached('/c')).toBe(false);
    engine.stop();
    await engine.preload('/d');
    expect(engine.hasCached('/b')).toBe(false);
    expect(engine.hasCached('/d')).toBe(true);
    await engine.preload('http://localhost/a');
    expect(urlsFetched.filter((url) => url === '/a')).toHaveLength(1);
    expect(urlsFetched).not.toContain('http://localhost/a');
  });

  it('reclaims several formerly pinned buffers when protection changes', async () => {
    const fake = createFakeAudioContext();
    const { fetcher } = makeFakeFetcher({ '/a': 100, '/b': 100, '/c': 100, '/d': 100 });
    const engine = new WebAudioEngine({ createAudioContext: () => fake.ctx, fetcher, maxCacheBytes: 2 * 48000 * 2 * 4 });
    engine.setPinnedSources(['/a', '/b', '/c', '/d']);
    await engine.preloadMany(['/a', '/b', '/c', '/d']);
    expect(['/a', '/b', '/c', '/d'].every((url) => engine.hasCached(url))).toBe(true);
    engine.setPinnedSources([]);
    expect(['/a', '/b', '/c', '/d'].filter((url) => engine.hasCached(url))).toEqual(['/c', '/d']);
  });

  it('releases old stream elements when their limit is exceeded', () => {
    const elements: AudioStreamElementLike[] = [];
    const engine = new WebAudioEngine({ maxStreamElements: 1, createAudioStreamElement: () => {
      const element: AudioStreamElementLike = { src: '', preload: '', currentTime: 0, duration: 1, volume: 1,
        loop: false, onended: null, play: async () => {}, pause: vi.fn(), load: vi.fn() };
      elements.push(element);
      return element;
    } });
    engine.prepareStream('/a');
    engine.prepareStream('/b');
    expect(engine.hasPreparedStream('/a')).toBe(false);
    expect(elements[0].pause).toHaveBeenCalled();
    expect(elements[0].src).toBe('');
    expect(engine.hasPreparedStream('/b')).toBe(true);
  });

  it('starts a warmed 35 MB mix stream without waiting for full-buffer decode', async () => {
    const fake = createFakeAudioContext('running');
    const url = './api/projects/robot-verbs/renders/7/mix.wav';
    let mediaTime = 0;
    let startedAt = 0;
    let paused = false;
    const media: AudioStreamElementLike = {
      src: url,
      preload: 'auto',
      get currentTime() { return mediaTime; },
      set currentTime(value: number) { mediaTime = value; },
      duration: 120,
      volume: 1,
      loop: false,
      onended: null,
      ontimeupdate: null,
      async play() { startedAt = performance.now(); },
      pause() { paused = true; },
      load() {},
    };
    const engine = new WebAudioEngine({
      createAudioContext: () => fake.ctx,
      createAudioStreamElement: () => media,
      fetcher: async () => ({ ok: true, status: 200, async arrayBuffer() { return new ArrayBuffer(35 * 1024 * 1024); } }),
    });
    engine.prepareStream(url);

    const pressedAt = performance.now();
    const started = await engine.startMix({ url, offsetSec: 0, loopOn: false });

    expect(started).toBe(true);
    expect(startedAt - pressedAt).toBeLessThan(150);
    expect(fake.decodeCalls).toHaveLength(0);
    expect(engine.getMode()).toBe('mix');
    engine.stop();
    expect(paused).toBe(true);
  });

  it('crossfades a newly decoded render at the live playhead without stopping playback', async () => {
    const fake = createFakeAudioContext('running');
    const oldUrl = './api/projects/robot-verbs/renders/7/mix.wav';
    const newUrl = './api/projects/robot-verbs/renders/8/mix.wav';
    const { fetcher } = makeFakeFetcher({ [oldUrl]: 12000, [newUrl]: 12000 });
    const engine = new WebAudioEngine({ createAudioContext: () => fake.ctx, fetcher });
    await engine.preload(oldUrl);
    await engine.preload(newUrl);
    expect(await engine.startMix({ url: oldUrl, offsetSec: 0, loopOn: true, loopStartSec: 4, loopEndSec: 40 })).toBe(true);
    fake.setTime(14.255);

    const switched = await engine.switchMixCrossfade({
      url: newUrl,
      fallbackOffsetSec: 0,
      loopOn: true,
      loopStartSec: 4,
      loopEndSec: 40,
      fadeSec: 0.02,
    });

    expect(switched).toBe(true);
    expect(fake.sources).toHaveLength(2);
    expect(fake.sources[1].starts[0].offset).toBeCloseTo(13.25, 3);
    expect(fake.sources[0].stops[0].when! - fake.sources[1].starts[0].when!).toBeCloseTo(0.02, 6);
    expect(engine.isPlaying()).toBe(true);
    expect(engine.getActiveUrls()).toEqual([newUrl]);
    expect(fake.gains.at(-1)?.rampCalls).toContainEqual({ value: 1, time: fake.sources[1].starts[0].when! + 0.02 });
    expect(fake.sources[1].node.loop).toBe(true);
    expect(fake.sources[1].node.loopStart).toBe(4);
    expect(fake.sources[1].node.loopEnd).toBe(40);
  });

  it('preloads and decodes the mix ahead of Play, then schedules start within <=10ms on resumed context with zero fetch on Play', async () => {
    const fake = createFakeAudioContext('running');
    const mixUrl = './api/projects/demo/mix.wav?rev=3';
    const { fetcher, urlsFetched } = makeFakeFetcher({ [mixUrl]: 1600 }); // 16s duration

    const engine = new WebAudioEngine({
      createAudioContext: () => fake.ctx,
      fetcher,
      scheduleAheadSec: 0.005,
    });

    // Decode ahead as soon as revision loads (before Play is pressed)
    const buf = await engine.preload(mixUrl);
    expect(buf).not.toBeNull();
    expect(engine.hasCached(mixUrl)).toBe(true);
    expect(urlsFetched).toEqual([mixUrl]);
    expect(fake.decodeCalls).toHaveLength(1);

    // Press Play at offset 4.0s with loop 2.0..6.0s
    const timeAtPlay = fake.ctx.currentTime;
    const started = await engine.startMix({
      url: mixUrl,
      offsetSec: 4.0,
      loopOn: true,
      loopStartSec: 2.0,
      loopEndSec: 6.0,
    });
    expect(started).toBe(true);

    // No network fetch or decode happened on Play press!
    expect(urlsFetched).toEqual([mixUrl]);
    expect(fake.decodeCalls).toHaveLength(1);

    // Scheduled via AudioBufferSourceNode.start(ctx.currentTime + <= 10 ms, offset)
    expect(fake.sources).toHaveLength(1);
    const src = fake.sources[0];
    expect(src.starts).toHaveLength(1);
    const startWhen = src.starts[0].when!;
    expect(startWhen).toBeGreaterThanOrEqual(timeAtPlay);
    expect(startWhen - timeAtPlay).toBeLessThanOrEqual(0.01);
    expect(src.starts[0].offset).toBe(4.0);

    // Gapless loop uses native loopStart / loopEnd without restarting
    expect(src.node.loop).toBe(true);
    expect(src.node.loopStart).toBe(2.0);
    expect(src.node.loopEnd).toBe(6.0);

    // Advance time past loopEnd (from 4.0s + 3.0s = 7.0s -> wraps to 3.0s) with NO new source created
    fake.setTime(startWhen + 3.0);
    expect(engine.getCurrentPositionSec()).toBeCloseTo(3.0, 5);
    expect(fake.sources).toHaveLength(1);
  });

  it('plays client-side stem sum synchronized at the exact same timestamp and updates monitor gains gaplessly', async () => {
    const fake = createFakeAudioContext('running');
    const bassUrl = './api/projects/demo/renders/4/stems/bass.wav';
    const drumsUrl = './api/projects/demo/renders/4/stems/drums.wav';
    const { fetcher } = makeFakeFetcher({ [bassUrl]: 1600, [drumsUrl]: 1600 });

    const engine = new WebAudioEngine({
      createAudioContext: () => fake.ctx,
      fetcher,
      scheduleAheadSec: 0.005,
    });

    await engine.preloadMany([bassUrl, drumsUrl]);

    const ok = await engine.startStems({
      stems: [
        { laneId: 'lane1', url: bassUrl, audible: true },
        { laneId: 'lane2', url: drumsUrl, audible: false },
      ],
      offsetSec: 2.5,
      loopOn: true,
      loopStartSec: 0,
      loopEndSec: 8.0,
    });
    expect(ok).toBe(true);
    expect(fake.sources).toHaveLength(2);
    expect(fake.gains).toHaveLength(2);

    // Both stems start at identical sample-accurate time and offset with identical loop bounds
    expect(fake.sources[0].starts[0].when).toBe(fake.sources[1].starts[0].when);
    expect(fake.sources[0].starts[0].offset).toBe(2.5);
    expect(fake.sources[1].starts[0].offset).toBe(2.5);
    expect(fake.sources[0].node.loopStart).toBe(0);
    expect(fake.sources[1].node.loopEnd).toBe(8.0);
    expect(fake.gains[0].node.gain.value).toBe(1);
    expect(fake.gains[1].node.gain.value).toBe(0);

    // Toggle monitor solo/mute live: updates gains in-place with zero restart
    const updated = engine.updateStemGains({ lane1: false, lane2: true });
    expect(updated).toBe(true);
    expect(fake.sources).toHaveLength(2); // No restart!
    expect(fake.gains[0].node.gain.value).toBe(0);
    expect(fake.gains[1].node.gain.value).toBe(1);
  });

  it('performs gapless A/B switch at the exact same playhead position and timestamp', async () => {
    const fake = createFakeAudioContext('running');
    const urlA = './api/projects/demo/mix.wav?rev=5';
    const urlB = './api/projects/demo/mix.wav?rev=4';
    const { fetcher } = makeFakeFetcher({ [urlA]: 1600, [urlB]: 1600 });

    const engine = new WebAudioEngine({
      createAudioContext: () => fake.ctx,
      fetcher,
      scheduleAheadSec: 0.005,
    });

    await engine.preloadMany([urlA, urlB]);

    await engine.startMix({
      url: urlA,
      offsetSec: 1.0,
      loopOn: false,
    });
    const startA = fake.sources[0].starts[0].when!;

    // Advance 2.25s into playback -> playhead is at 3.25s
    fake.setTime(startA + 2.25);
    expect(engine.getCurrentPositionSec()).toBeCloseTo(3.25, 5);

    const switched = await engine.switchMixGapless({
      url: urlB,
      loopOn: false,
    });
    expect(switched).toBe(true);
    expect(fake.sources).toHaveLength(2);

    // Old source stopped at exact same switchAt that new source starts, at offset 3.25s
    const stopA = fake.sources[0].stops[0].when!;
    const startB = fake.sources[1].starts[0].when!;
    expect(stopA).toBe(startB);
    expect(fake.sources[1].starts[0].offset).toBeCloseTo(3.25, 5);
  });

  it('auditions a sample slice with duration without altering project buffer cache', async () => {
    const fake = createFakeAudioContext('running');
    const smpUrl = './api/projects/demo/samples/smp1/audio';
    const { fetcher } = makeFakeFetcher({ [smpUrl]: 400 }); // 4s

    const engine = new WebAudioEngine({
      createAudioContext: () => fake.ctx,
      fetcher,
      scheduleAheadSec: 0.005,
    });

    await engine.preload(smpUrl);
    const ok = await engine.startAudition({
      url: smpUrl,
      startSec: 0.5,
      endSec: 1.25,
      loop: false,
    });
    expect(ok).toBe(true);
    expect(fake.sources).toHaveLength(1);
    expect(fake.sources[0].starts[0].offset).toBe(0.5);
    expect(fake.sources[0].starts[0].duration).toBeCloseTo(0.75, 5);
  });
});
