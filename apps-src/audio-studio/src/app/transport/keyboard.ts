import type { Selection } from '../../shared/contract';
import type { LoopRange, TransportCommand } from './transport-state';
import { beatsPerBar } from './transport-state';

export function isEditableTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') return false;
  const el = target as HTMLElement;
  const tag = (el.tagName ?? '').toUpperCase();
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (el.isContentEditable) return true;
  if (typeof el.getAttribute === 'function') {
    const ce = el.getAttribute('contenteditable');
    if (ce === '' || ce === 'true' || ce === 'plaintext-only') return true;
  }
  if (typeof el.closest === 'function') {
    if (el.closest('input, textarea, select, [contenteditable="true"], [contenteditable=""]')) {
      return true;
    }
  }
  return false;
}

export interface KeyboardContext {
  sig: readonly [number, number];
  loopOn: boolean;
  selection: Selection | null;
  focusedLaneId: string | null;
  sections: ReadonlyArray<{ startBeat: number; endBeat: number }>;
  dispatch: (cmd: TransportCommand) => void;
  clearSelection: () => void;
}

/**
 * Pure DAW keyboard shortcut dispatcher per CONTRACT §14.4 & §14.7.
 * Returns true if the event was handled.
 */
export function handleGlobalKeyDown(e: KeyboardEvent, ctx: KeyboardContext): boolean {
  // Never fire shortcuts when focus is inside a text field or editable element.
  if (isEditableTarget(e.target)) return false;
  if (typeof document !== 'undefined' && isEditableTarget(document.activeElement)) return false;

  // Ignore browser/OS modifier chords (Ctrl/Meta/Alt).
  if (e.ctrlKey || e.metaKey || e.altKey) return false;

  const key = e.key;
  const bpb = beatsPerBar(ctx.sig);

  if (key === ' ' || e.code === 'Space') {
    e.preventDefault();
    ctx.dispatch({ cmd: 'toggle' });
    return true;
  }

  if (key === 'Enter') {
    // Allow Enter to activate focused buttons naturally only when target is a button?
    // Wait: CONTRACT §14.7 specifies Enter = stop/return when not in text fields.
    // Let buttons handle Enter only if explicitly focused on a non-body button inside a form/dialog;
    // otherwise Enter stops transport.
    const tag = ((e.target as HTMLElement | null)?.tagName ?? '').toUpperCase();
    if (tag === 'BUTTON' || tag === 'A') return false;
    e.preventDefault();
    ctx.dispatch({ cmd: 'stop' });
    return true;
  }

  if (key === 'Home') {
    e.preventDefault();
    ctx.dispatch({ cmd: 'home' });
    return true;
  }

  if (key === 'End') {
    e.preventDefault();
    ctx.dispatch({ cmd: 'end' });
    return true;
  }

  if (key === 'ArrowLeft') {
    e.preventDefault();
    ctx.dispatch({ cmd: 'step', beats: e.shiftKey ? -1 : -bpb });
    return true;
  }

  if (key === 'ArrowRight') {
    e.preventDefault();
    ctx.dispatch({ cmd: 'step', beats: e.shiftKey ? 1 : bpb });
    return true;
  }

  if (key === 'l' || key === 'L') {
    e.preventDefault();
    let fallbackRange: LoopRange | null = null;
    if (!ctx.loopOn && ctx.selection?.kind === 'time_range') {
      fallbackRange = { startBeat: ctx.selection.startBeat, endBeat: ctx.selection.endBeat };
    }
    ctx.dispatch({ cmd: 'loop-enabled', on: !ctx.loopOn, fallbackRange });
    return true;
  }

  if (key === '[') {
    e.preventDefault();
    ctx.dispatch({ cmd: 'loop-in' });
    return true;
  }

  if (key === ']') {
    e.preventDefault();
    ctx.dispatch({ cmd: 'loop-out' });
    return true;
  }

  if (key === 's' || key === 'S') {
    if (!ctx.focusedLaneId) return false;
    e.preventDefault();
    ctx.dispatch({ cmd: 'monitor-solo', laneId: ctx.focusedLaneId });
    return true;
  }

  if (key === 'm' || key === 'M') {
    if (!ctx.focusedLaneId) return false;
    e.preventDefault();
    ctx.dispatch({ cmd: 'monitor-mute', laneId: ctx.focusedLaneId });
    return true;
  }

  if (key === 'b' || key === 'B') {
    e.preventDefault();
    ctx.dispatch({ cmd: 'ab-toggle' });
    return true;
  }

  if (key === ',') {
    e.preventDefault();
    ctx.dispatch({
      cmd: 'jump-section',
      direction: 'prev',
      sections: [...ctx.sections],
    });
    return true;
  }

  if (key === '.') {
    e.preventDefault();
    ctx.dispatch({
      cmd: 'jump-section',
      direction: 'next',
      sections: [...ctx.sections],
    });
    return true;
  }

  if (key === 'Escape') {
    e.preventDefault();
    ctx.clearSelection();
    return true;
  }

  return false;
}
