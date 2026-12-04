// @vitest-environment happy-dom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { UiApi } from '../../shared/contract';
import { useSelection } from '../../app/selection';
import uiModule, { ArrangerPanel } from './ui';
import { createFixtureDoc } from './test-helpers';

describe('Arranger and Comments UI (read-only owner surface + comment routing)', () => {
  beforeEach(() => {
    useSelection.getState().set(null);
  });

  afterEach(() => {
    cleanup();
    delete window.domios;
  });

  it('selects clip on click and updates playhead from aus:playhead event', () => {
    const doc = createFixtureDoc();
    const api: UiApi = {
      url: (p) => `./api/${p}`,
      get: vi.fn() as any,
      getText: vi.fn(async () => ''),
      post: vi.fn() as any,
      ops: vi.fn() as any,
    };

    render(<ArrangerPanel slug="demo" doc={doc} revision={42} changedIds={new Set()} api={api} />);

    const clip2 = document.querySelector('[data-agent-id="clip:clip2"]')!;
    fireEvent.click(clip2);
    expect(useSelection.getState().selection).toEqual({ kind: 'clip', clipId: 'clip2' });

    // Dispatch playhead event at beat 32 (50% of 64 beats)
    fireEvent(window, new CustomEvent('aus:playhead', { detail: { beat: 32, sec: 16, playing: true } }));
    const playhead = screen.getByTestId('playhead-ruler');
    expect(playhead.style.left).toBe('50%');

    // Exports the arranger panel
    expect(uiModule.panels.map((p) => p.region)).toEqual(['centre-top']);
  });
  it('uses quiet borders until a clip is selected and gives the empty prompt a primary action', () => {
    const api: UiApi = { url: (p) => p, get: vi.fn() as any, getText: vi.fn() as any, post: vi.fn() as any, ops: vi.fn() as any };
    for (const theme of ['dark', 'light']) {
      document.documentElement.setAttribute('data-ct-theme', theme);
      useSelection.getState().set(null);
      const doc = createFixtureDoc();
      const view = render(<ArrangerPanel slug="demo" doc={doc} revision={42} changedIds={new Set()} api={api} />);
      const section = view.container.querySelector<HTMLElement>('[data-agent-id="section:sec1"]')!;
      const clip = view.container.querySelector<HTMLElement>('[data-agent-id="clip:clip1"]')!;
      expect(section.style.borderColor).toBe('var(--aus-grid-hairline)');
      expect(clip.style.borderColor).toBe('var(--aus-grid-hairline)');
      fireEvent.click(clip);
      expect(clip.style.borderColor).toBe('var(--ct-accent)');
      view.unmount();
    }
    useSelection.getState().set(null);
    const empty = createFixtureDoc({ lanes: [], clips: [], sections: [] });
    render(<ArrangerPanel slug="demo" doc={empty} revision={0} changedIds={new Set()} api={api} />);
    expect(screen.getByText('Add a sample to start.').className).toContain('text-[13px]');
    expect(screen.getByRole('button', { name: 'Add sample' }).className).toContain('aus-btn-primary');
    document.documentElement.removeAttribute('data-ct-theme');
  });

});
