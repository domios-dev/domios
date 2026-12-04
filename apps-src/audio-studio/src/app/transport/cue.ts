export interface AgentCuePayload {
  startBeat: number;
  endBeat: number;
  loop?: boolean;
  note?: string;
  project?: string;
}

function parseCuePayload(raw: unknown): AgentCuePayload | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const startBeat = Number(obj.startBeat);
  const endBeat = Number(obj.endBeat);
  if (!Number.isFinite(startBeat) || !Number.isFinite(endBeat) || endBeat <= startBeat || startBeat < 0) {
    return null;
  }
  return {
    startBeat,
    endBeat,
    loop: typeof obj.loop === 'boolean' ? obj.loop : undefined,
    note: typeof obj.note === 'string' && obj.note.trim() ? obj.note.trim() : undefined,
    project: typeof obj.project === 'string' && obj.project.trim() ? obj.project.trim() : undefined,
  };
}

/**
 * Subscribe to the `cue` Domios open handle (CONTRACT §14.5) and `aus:cue` window event fallback.
 * Never auto-plays and never moves the playhead — only delivers the suggestion to the shell.
 */
export function subscribeCueHandle(cb: (cue: AgentCuePayload) => void): () => void {
  const unsubs: Array<() => void> = [];

  const onHandle = typeof window !== 'undefined' ? window.domios?.onHandle : undefined;
  if (typeof onHandle === 'function') {
    const u = onHandle('cue', (raw) => {
      const parsed = parseCuePayload(raw);
      if (parsed) cb(parsed);
    });
    if (typeof u === 'function') unsubs.push(u);
  }

  if (typeof window !== 'undefined') {
    const onCustom = (ev: Event) => {
      const parsed = parseCuePayload((ev as CustomEvent).detail);
      if (parsed) cb(parsed);
    };
    window.addEventListener('aus:cue', onCustom);
    unsubs.push(() => window.removeEventListener('aus:cue', onCustom));
  }

  return () => {
    for (const u of unsubs) u();
  };
}
