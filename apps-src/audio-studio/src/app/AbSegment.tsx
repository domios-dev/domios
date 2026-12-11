import React from 'react';
import type { RenderManifest } from '../shared/contract';
import type { AbState } from './transport/transport-state';

export interface AbSegmentProps {
  ab: AbState;
  playing: boolean;
  source: 'project' | 'audition';
  currentRevision: number;
  manifests: readonly RenderManifest[];
  onPlaySide: (side: 'A' | 'B') => void;
}

/** Compare the previous and latest rendered mixes. */
export function AbSegment({ ab, playing, source, manifests, onPlaySide }: AbSegmentProps): React.ReactElement | null {
  const [latest, previous] = manifests;
  if (!latest || !previous) return null;
  const pairActive = ab.enabled && ab.revA === previous.revision && ab.revB === latest.revision;
  return (
    <div className="aus-segmented" role="group" aria-label="A/B comparison" data-agent-id="revisions" data-testid="ab-segment">
      {([['A', previous], ['B', latest]] as const).map(([side, manifest]) => {
        const selected = pairActive && ab.active === side;
        return <button key={side} type="button" className={`aus-segmented-btn aus-mono${selected ? ' is-selected' : ''}`}
          aria-pressed={selected} aria-label={`Play side ${side}, rev ${manifest.revision}`}
          data-testid={`ab-side-${side.toLowerCase()}`} onClick={() => onPlaySide(side)}>
          {selected && playing && source === 'project' && <span className="aus-dot aus-dot-playing" data-testid={`ab-playing-dot-${side}`} aria-hidden="true" />}
          {side} · rev {manifest.revision}
        </button>;
      })}
    </div>
  );
}
