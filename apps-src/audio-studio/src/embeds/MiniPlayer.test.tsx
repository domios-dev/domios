// @vitest-environment happy-dom
import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { MiniPlayer } from './MiniPlayer';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('loads only on Play, stops another iframe, and releases audio on unmount', () => {
  const channels: FakeChannel[] = [];
  class FakeChannel {
    onmessage: (() => void) | null = null;
    close = vi.fn();
    constructor(public name: string) { channels.push(this); }
    postMessage() { for (const other of channels) if (other !== this) other.onmessage?.(); }
  }
  const players: Array<{ pause: ReturnType<typeof vi.fn>; load: ReturnType<typeof vi.fn>; removeAttribute: ReturnType<typeof vi.fn>; play: ReturnType<typeof vi.fn> }> = [];
  class FakeAudio {
    pause = vi.fn(); load = vi.fn(); removeAttribute = vi.fn(); play = vi.fn().mockResolvedValue(undefined);
    preload = ''; loop = false; src = ''; currentTime = 0;
    constructor() { players.push(this); }
  }
  vi.stubGlobal('BroadcastChannel', FakeChannel); vi.stubGlobal('Audio', FakeAudio);
  const first = render(<MiniPlayer src="/one.wav" label="One" duration="0:10" />);
  const second = render(<MiniPlayer src="/two.wav" label="Two" duration="0:10" />);
  expect(players).toHaveLength(0);
  fireEvent.click(screen.getByRole('button', { name: 'Play One' }));
  expect(players).toHaveLength(1);
  act(() => channels[0].onmessage?.());
  expect(players[0].pause).toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Play One' }));
  fireEvent.click(screen.getByRole('button', { name: 'Play Two' }));
  expect(players[1].pause).toHaveBeenCalled();
  expect(players[1].removeAttribute).toHaveBeenCalledWith('src');
  second.unmount();
  expect(players[2].pause).toHaveBeenCalled();
  expect(players[2].removeAttribute).toHaveBeenCalledWith('src');
  expect(channels[1].close).toHaveBeenCalled();
  first.unmount();
});
