import React, { useEffect, useRef, useState } from 'react';
import { MiniPlayer } from './MiniPlayer';
import './embeds.css';

type Params = { project?: string; from?: number; to?: number; track?: string };
type Job = { state: 'idle' | 'rendering' | 'done' | 'failed'; stage: string; progress: number; etaSec: number | null; level: { peakDb: number; rmsDb: number } | null; result?: { file: string; revision: number; durationSec: number; lufs: number; peakDbfs: number; revealPath?: string } };
type Render = { revision: number; durationSec: number; loudnessLufs: number; peakDbfs: number };
type Project = { title: string; bars: number; tempo: { bpm: number; sig: number[] }; lanes: Array<{ id: string }>; clips: Array<{ laneId: string; startBeat: number; lengthBeats: number }> };
type Bridge = { embed?: { readOnly?: boolean; params?: Params }; apiUrl?: (path: string) => string; embedState?: (s: object) => void; ready?: () => void };
const bridge = () => window.domios as (typeof window.domios & Bridge);
const url = (path: string) => bridge()?.apiUrl?.(path) ?? `/api/${path}`;
const time = (n: number) => `${Math.floor(n / 60)}:${String(Math.floor(n % 60)).padStart(2, '0')}`;
const db = (n: number) => n.toFixed(1).replace('-', '−');
async function get<T>(path: string): Promise<T> { const res = await fetch(url(path)); if (!res.ok) throw new Error('Unavailable'); return res.json() as Promise<T>; }

export function EmbedRouter({ view, params }: { view: string; params: Params }) {
  const [project, setProject] = useState<Project | null>(null);
  const [job, setJob] = useState<Job | null>(null);
  const [renders, setRenders] = useState<Render[]>([]);
  const [error, setError] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const jobRequest = useRef(0);
  const refreshJob = useRef<() => void>(() => {});
  const [readOnly, setReadOnly] = useState(() => bridge()?.embed?.readOnly === true || ['true', '1', 'yes'].includes(new URLSearchParams(location.search).get('readOnly')?.toLowerCase() ?? '') || (window.parent !== window && !bridge()?.embed));
  const slug = typeof params.project === 'string' ? params.project : '';
  const base = `projects/${encodeURIComponent(slug)}`;
  useEffect(() => {
    bridge()?.ready?.();
    const init = (event: MessageEvent) => {
      if (event.source !== window.parent || event.data?.protocol !== 'domios.app/1' || event.data?.type !== 'domios:init') return;
      const authority = bridge()?.embed?.readOnly ?? event.data?.embed?.readOnly;
      if (typeof authority === 'boolean') setReadOnly(authority || ['true', '1', 'yes'].includes(new URLSearchParams(location.search).get('readOnly')?.toLowerCase() ?? ''));
    };
    window.addEventListener('message', init);
    return () => window.removeEventListener('message', init);
  }, []);
  useEffect(() => {
    if (!slug) { setError(true); return; }
    let active = true;
    void get<Project>(base).then((value) => { if (active) setProject(value); }).catch(() => { if (active) setError(true); });
    if (view === 'mix') void get<{ renders: Render[] }>(`${base}/renders`).then((value) => { if (active) setRenders(value.renders.slice(0, 2)); }).catch(() => { if (active) setError(true); });
    if (view === 'render-progress') { const serial = ++jobRequest.current; void get<Job>(`${base}/render-job`).then((value) => { if (active && serial === jobRequest.current) setJob(value); }).catch(() => { if (active && serial === jobRequest.current) setError(true); }); }
    return () => { active = false; };
  }, [slug, view]);
  useEffect(() => {
    if (view !== 'render-progress' || !slug) return;
    let active = true;
    const refresh = () => { const serial = ++jobRequest.current; void get<Job>(`${base}/render-job`).then((value) => { if (active && serial === jobRequest.current) { setJob(value); setRetrying(false); } }).catch(() => { if (active && serial === jobRequest.current) { setRetrying(false); setError(true); } }); };
    refreshJob.current = refresh;
    if (typeof EventSource === 'undefined') return () => { active = false; refreshJob.current = () => {}; };
    const stream = new EventSource(url(`render-events?project=${encodeURIComponent(slug)}`));
    stream.onopen = refresh;
    for (const type of ['render_started', 'render_progress', 'render_done', 'render_failed']) stream.addEventListener(type, refresh);
    return () => { active = false; refreshJob.current = () => {}; stream.close(); };
  }, [slug, view]);
  useEffect(() => {
    if (view !== 'render-progress' || !job) return;
    const status = job.state === 'rendering' ? `${job.stage} · ${Math.round(job.progress * 100)}%` : job.state === 'done' ? 'Render complete' : job.state === 'failed' ? "Couldn't render the mix." : 'Ready to render';
    bridge()?.embedState?.({ status, progress: job.progress * 100 });
  }, [job, view]);
  if (error || !slug) return <main className="audio-embed"><p>Audio preview unavailable.</p></main>;
  if (!project) return <main className="audio-embed"><p>Loading audio…</p></main>;
  const from = params.from ?? 1;
  const to = params.to ?? project.bars + 1;
  const validRange = Number.isInteger(from) && Number.isInteger(to) && from >= 1 && from < to && to <= project.bars + 1;
  const validTrack = !params.track || project.lanes.some((lane) => lane.id === params.track);
  const lanes = project.lanes.filter((lane) => !params.track || lane.id === params.track).slice(0, 4);
  const beatsPerBar = project.tempo.sig[0] || 4;
  const startBeat = (from - 1) * beatsPerBar, endBeat = (to - 1) * beatsPerBar;
  const renderPlayer = (r: Render, label: string) => <MiniPlayer key={r.revision} src={url(`${base}/renders/${r.revision}/mix.wav`)} label={label} duration={time(r.durationSec)} />;
  return <main className="audio-embed"><h2>{project.title}</h2>
    {view === 'mix' && <><p className="embed-muted">Mix comparison</p>{renders.length ? renders.map((r, i) => renderPlayer(r, i === 0 ? 'Latest mix' : 'Previous mix')) : <p>No renders yet.</p>}</>}
    {view === 'render-progress' && (!job ? <p>Loading render…</p> : job.state === 'rendering' ? <><p>{job.stage} · {Math.round(job.progress * 100)}% {job.etaSec !== null && `· ~${Math.ceil(job.etaSec)}s left`}</p><progress max={1} value={job.progress} />{job.level && <p className="embed-muted">Level {db(job.level.peakDb)} dBFS peak · {db(job.level.rmsDb)} dBFS RMS</p>}</> : job.state === 'done' && job.result ? <><p>{job.result.file.split(/[\\/]/).pop()} · {time(job.result.durationSec)} · {db(job.result.lufs)} LUFS · {db(job.result.peakDbfs)} dBFS</p>{renderPlayer({ revision: job.result.revision, durationSec: job.result.durationSec, loudnessLufs: job.result.lufs, peakDbfs: job.result.peakDbfs }, 'Mix')}{!readOnly && job.result.revealPath && bridge()?.revealPath && <button onClick={() => void bridge()?.revealPath?.(job.result!.revealPath!)}>Show in folder</button>}</> : job.state === 'failed' ? <><p>● Couldn't render the mix.</p>{!readOnly && <button disabled={retrying} onClick={() => { setRetrying(true); void fetch(url(`${base}/render`), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ wait: false }) }).then((res) => { if (!res.ok) throw new Error(); refreshJob.current(); }).catch(() => { setRetrying(false); setError(true); }); }}>Retry</button>}</> : <p>Ready to render.</p>)}
    {view === 'play' && <><p className="embed-muted">Quick preview</p>{validRange && validTrack ? <><svg className="embed-arrangement" viewBox="0 0 300 32" role="img" aria-label="Arrangement preview" preserveAspectRatio="none"><rect width="300" height="32" rx="3" fill="var(--ct-surface, #141b24)" />{project.clips.filter((clip) => lanes.some((lane) => lane.id === clip.laneId) && clip.startBeat < endBeat && clip.startBeat + clip.lengthBeats > startBeat).slice(0, 64).map((clip, index) => { const left = Math.max(startBeat, clip.startBeat), right = Math.min(endBeat, clip.startBeat + clip.lengthBeats), lane = lanes.findIndex((item) => item.id === clip.laneId); return <rect key={index} x={(left - startBeat) / (endBeat - startBeat) * 300} y={lane * 8 + 1} width={Math.max(1, (right - left) / (endBeat - startBeat) * 300)} height="6" rx="2" fill="var(--ct-accent, #58a6ff)" opacity="0.7" />; })}</svg><MiniPlayer label="Arrangement" duration={time((to - from) * beatsPerBar * 60 / project.tempo.bpm)} src={url(`${base}/mix.wav?${new URLSearchParams({ quality: 'preview', ...(params.from !== undefined || params.to !== undefined ? { bars: `${from}..${to}` } : {}), ...(params.track ? { solo: params.track } : {}) })}`)} /></> : <p>Preview unavailable.</p>}</>}
  </main>;
}
