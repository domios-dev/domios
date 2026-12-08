import type { Selection } from '../../../shared/contract';
import { formatBarBeat, formatHz, formatSec } from './units';

/**
 * Formats any of the 6 Selection kinds per TEXT-FORMATS §4.
 */
export function formatSelectionLabel(selection: Selection, sig: readonly [number, number] = [4, 4]): string {
  switch (selection.kind) {
    case 'ui_region':
      return 'UI area';
    case 'time_range': {
      const start = formatBarBeat(selection.startBeat, sig);
      const end = formatBarBeat(selection.endBeat, sig);
      const lanes =
        selection.laneIds && selection.laneIds.length > 0 ? ` ${selection.laneIds.join(',')}` : '';
      return `bars ${start}..${end}${lanes}`;
    }
    case 'notes': {
      const notes = selection.noteIds.join(',');
      const via = selection.clipId ? ` (via ${selection.clipId})` : '';
      return `${selection.patternId} notes ${notes}${via}`;
    }
    case 'clip':
      return selection.clipId;
    case 'spectrogram_region':
      return `${selection.sampleId} ${formatSec(selection.startSec)}..${formatSec(selection.endSec)} ${formatHz(selection.lowHz)}..${formatHz(selection.highHz)}`;
    case 'sample_range':
      return `${selection.sampleId} ${formatSec(selection.startSec)}..${formatSec(selection.endSec)}`;
    case 'item':
      return selection.targetId;
  }
}
