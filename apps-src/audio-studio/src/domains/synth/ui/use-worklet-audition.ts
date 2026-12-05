import { useCallback, useEffect, useRef, useState } from 'react';
import type { EngineDef, Instrument, PanelProps, ProjectDoc } from '../../../shared/contract';
import type { WorkletMessage } from '../worklet/aus-voice-processor';
import { createBrowserWam, type BrowserWam } from '../../plugin/browser';

/** Lazily-initialized Web Audio Worklet audition handle (browser only). */
export function useWorkletAudition(api: PanelProps["api"], doc: ProjectDoc, selectedId: string | null) {
  const ctxRef = useRef<AudioContext | null>(null);
  const nodeRef = useRef<AudioWorkletNode | null>(null);
  const initPromiseRef = useRef<Promise<AudioWorkletNode | null> | null>(null);
  const seedRef = useRef(1);
  const wamRef = useRef<{ key: string; chain: BrowserWam[] } | null>(null);
  const wamPendingRef = useRef<Promise<BrowserWam[] | null> | null>(null);
  const heldRef = useRef(new Map<number, { kind: 'wam' | 'native'; host?: BrowserWam; context?: AudioContext }>());
  const wamEventsRef = useRef<Promise<void>>(Promise.resolve());
  const disposedRef = useRef(false);
  const [wamStatus, setWamStatus] = useState('');

  const ensureNode = useCallback(async (): Promise<AudioWorkletNode | null> => {
    if (nodeRef.current) {
      if (ctxRef.current?.state === 'suspended') {
        await ctxRef.current.resume().catch(() => {});
      }
      return nodeRef.current;
    }
    if (initPromiseRef.current) return initPromiseRef.current;

    initPromiseRef.current = (async () => {
      const AudioCtx =
        typeof window !== 'undefined'
          ? (window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext)
          : undefined;
      if (!AudioCtx) return null;
      try {
        const audioCtx = ctxRef.current ?? new AudioCtx();
        if (!audioCtx.audioWorklet) return null;
        await audioCtx.audioWorklet.addModule(new URL('../worklet/aus-voice-processor.ts', import.meta.url));
        const node = new AudioWorkletNode(audioCtx, 'aus-voice-processor', {
          numberOfInputs: 0,
          numberOfOutputs: 1,
          outputChannelCount: [2],
        });
        node.connect(audioCtx.destination);
        ctxRef.current = audioCtx;
        nodeRef.current = node;
        if (audioCtx.state === 'suspended') {
          await audioCtx.resume().catch(() => {});
        }
        return node;
      } catch {
        return null;
      }
    })();

    return initPromiseRef.current;
  }, []);

  const ensureWam = useCallback(async (instrument: Instrument): Promise<BrowserWam[] | null> => {
    if (!instrument.plugin) return null;
    const lane = doc.lanes.find((item) => item.instrumentId === instrument.id);
    const key = JSON.stringify([instrument.plugin, instrument.pluginState, instrument.params, lane?.inserts]);
    if (wamRef.current?.key === key) return wamRef.current.chain;
    if (wamPendingRef.current) {
      await wamPendingRef.current;
      if (wamRef.current?.key === key) return wamRef.current.chain;
      if (disposedRef.current) return null;
    }
    wamPendingRef.current = (async () => {
      const AudioCtx = typeof window !== 'undefined' ? (window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext) : undefined;
      if (!AudioCtx) return null;
      let context = ctxRef.current;
      if (wamRef.current) {
        for (const [pitch, held] of heldRef.current) {
          if (held.kind === 'wam' && held.host && wamRef.current.chain.includes(held.host)) {
            held.host?.schedule({ type: 'wam-midi', time: held.context?.currentTime ?? 0, data: { bytes: [0x80, pitch, 0] } });
            heldRef.current.delete(pitch);
          }
        }
        for (const item of wamRef.current.chain) item.destroy();
        // Processor names cannot be unregistered from an AudioWorkletGlobalScope.
        await context?.close();
        context = null; nodeRef.current = null; initPromiseRef.current = null;
      }
      context ??= new AudioCtx();
      ctxRef.current = context;
      wamRef.current = null;
      const chain: BrowserWam[] = [];
      setWamStatus('Loading audition…');
      try {
        if (context.state === 'suspended') await context.resume();
        chain.push(await createBrowserWam(context, api, instrument.plugin!, instrument.pluginState, [doc.slug, lane?.id ?? 'audition', instrument.plugin!.id, instrument.plugin!.sha256].join(':')));
        for (const insert of lane?.inserts ?? []) chain.push(await createBrowserWam(context, api, insert.plugin, insert.state, [doc.slug, lane!.id, insert.slot, insert.plugin.id, insert.plugin.sha256].join(':')));
        for (let i = 0; i < chain.length; i++) chain[i].node.connect(chain[i + 1]?.node ?? context.destination);
        for (const [id, value] of Object.entries(instrument.params)) if (typeof value === 'number') chain[0].schedule({ type: 'wam-automation', time: context.currentTime, data: { id, value, normalized: false } });
        for (let i = 0; i < (lane?.inserts?.length ?? 0); i++) for (const [id, value] of Object.entries(lane!.inserts![i].params)) chain[i + 1].schedule({ type: 'wam-automation', time: context.currentTime, data: { id, value, normalized: false } });
        if (disposedRef.current) { for (const item of chain) item.destroy(); return null; }
        wamRef.current = { key, chain };
        setWamStatus('Audition ready');
        return chain;
      } catch (error) {
        for (const item of chain) item.destroy();
        if (!disposedRef.current) setWamStatus(`Audition unavailable: ${error instanceof Error ? error.message : String(error)}`);
        return null;
      }
    })();
    try { return await wamPendingRef.current; } finally { wamPendingRef.current = null; }
  }, [api, doc.lanes, doc.slug]);

  useEffect(() => {
    disposedRef.current = false;
    return () => {
      disposedRef.current = true;
      for (const [pitch, held] of heldRef.current) if (held.kind === 'wam') held.host?.schedule({ type: 'wam-midi', time: held.context?.currentTime ?? 0, data: { bytes: [0x80, pitch, 0] } });
      heldRef.current.clear();
      for (const item of wamRef.current?.chain ?? []) item.destroy();
      wamRef.current = null;
      if (ctxRef.current) {
        ctxRef.current.close().catch(() => {});
        ctxRef.current = null;
        nodeRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    const heldNotes = [...heldRef.current.entries()];
    heldRef.current.clear();
    wamEventsRef.current = wamEventsRef.current.then(() => {
      for (const [pitch, held] of heldNotes) {
        if (held.kind === 'wam') held.host?.schedule({ type: 'wam-midi', time: held.context?.currentTime ?? 0, data: { bytes: [0x80, pitch, 0] } });
        else nodeRef.current?.port.postMessage({ type: 'noteOff', pitch });
      }
    }).catch(() => {});
  }, [selectedId]);

  const post = useCallback(
    async (msg: WorkletMessage) => {
      const node = await ensureNode();
      node?.port.postMessage(msg);
    },
    [ensureNode],
  );

  const noteOn = useCallback(
    (instrument: Instrument, pitch: number, engineDef?: EngineDef) => {
      const previous = heldRef.current.get(pitch);
      if (previous?.kind === 'wam') wamEventsRef.current = wamEventsRef.current.then(() => { previous.host?.schedule({ type: 'wam-midi', time: previous.context?.currentTime ?? 0, data: { bytes: [0x80, pitch, 0] } }); });
      const held: { kind: 'wam' | 'native'; host?: BrowserWam; context?: AudioContext } = { kind: instrument.engine === 'wam' ? 'wam' : 'native' };
      heldRef.current.set(pitch, held);
      if (instrument.engine === 'wam') {
        wamEventsRef.current = wamEventsRef.current.then(async () => { const chain = await ensureWam(instrument); if (chain && ctxRef.current) { held.host = chain[0]; held.context = ctxRef.current; chain[0].schedule({ type: 'wam-midi', time: ctxRef.current.currentTime, data: { bytes: [0x90, pitch, 108] } }); } }).catch(() => {});
        return;
      }
      const seed = seedRef.current++;
      void post({
        type: 'noteOn',
        pitch,
        velocity: 0.85,
        seed,
        instrument,
        ...(engineDef ? { engineDef } : {}),
      });
    },
    [post, ensureWam],
  );

  const noteOff = useCallback(
    (pitch: number) => {
      const held = heldRef.current.get(pitch);
      heldRef.current.delete(pitch);
      if (held?.kind === 'wam') {
        wamEventsRef.current = wamEventsRef.current.then(() => { held.host?.schedule({ type: 'wam-midi', time: held.context?.currentTime ?? 0, data: { bytes: [0x80, pitch, 0] } }); }).catch(() => {});
      } else if (held) void post({ type: 'noteOff', pitch });
    },
    [post],
  );

  return { noteOn, noteOff, wamStatus };
}
