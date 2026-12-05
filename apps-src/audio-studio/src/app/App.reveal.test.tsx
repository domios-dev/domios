// @vitest-environment happy-dom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ProjectDoc, UiApi } from '../shared/contract';
import { App, computeArrangerDefaultHeightPx, deriveSaveStatusFromInfo } from './App';
import { apiUrl, createUiApi } from './api';
import { ExportSheet } from './ExportSheet';
import { useSelection } from './selection';
import { WebAudioEngine, type AudioBufferLike, type AudioBufferSourceNodeLike, type AudioContextLike, type AudioStreamElementLike, type GainNodeLike } from './transport/audio-engine';
import { useListeningStore } from './transport/listening-store';
import arrangeUiModule from '../domains/arrange/ui';
import libraryUiModule, { LibraryPanel, SamplePanel, useLibraryView } from '../domains/library/ui';

import { makeFixtureDoc } from './appTestFixture';

function getAccessibleName(el: Element): string {
  const aria = el.getAttribute('aria-label');
  if (aria && aria.trim()) return aria.trim();
  const text = el.textContent;
  return text ? text.trim() : '';
}

beforeEach(() => {
  localStorage.clear();
  useSelection.getState().set(null);
  useLibraryView.getState().selectSample(null);
  window.history.replaceState({}, '', '/');
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete (window as { domios?: unknown }).domios;
});

describe('Show in folder (window.domios.revealPath) and Copy path fallbacks', () => {
  it('ExportSheet calls revealPath only from click, handles success, and falls back to Copy path and shows reveal refusal codes', async () => {
    const doc = makeFixtureDoc('demo', 'Demo Track');
    const absWav = '/var/studio/exports/demo.wav';
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });

    // 1. Success path
    const revealSpy = vi.fn(async () => ({ ok: true }));
    window.domios = { revealPath: revealSpy };

    const { unmount } = render(
      <ExportSheet
        open
        doc={doc}
        onClose={() => {}}
        onExport={async () => ({ ok: true, message: 'Exported to exports/demo.wav', absolutePath: absWav })}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Export WAV' }));
    const revealBtn = await screen.findByTestId('export-reveal-btn');
    expect(revealBtn.textContent).toContain('Show in folder');
    expect(revealSpy).not.toHaveBeenCalled();

    fireEvent.click(revealBtn);
    await waitFor(() => expect(revealSpy).toHaveBeenCalledWith(absWav));
    expect(revealSpy).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('export-reveal-btn').textContent).toContain('Show in folder');
    unmount();

    // 2. reveal_local_only fallback -> Copy path with the host error
    const remoteRevealSpy = vi.fn(async () => ({ ok: false, error: 'reveal_local_only' }));
    window.domios = { revealPath: remoteRevealSpy };
    const r2 = render(
      <ExportSheet
        open
        doc={doc}
        onClose={() => {}}
        onExport={async () => ({ ok: true, message: 'Exported to exports/demo.wav', absolutePath: absWav })}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Export WAV' }));
    const btn2 = await screen.findByTestId('export-reveal-btn');
    expect(remoteRevealSpy).not.toHaveBeenCalled();
    fireEvent.click(btn2);

    await waitFor(() => {
      const updated = screen.getByTestId('export-reveal-btn');
      expect(updated.textContent).toContain('Copy path');
      expect(updated.getAttribute('data-mode')).toBe('copy');
    });
    expect(screen.getByTestId('export-status').textContent).toContain('reveal_local_only');

    fireEvent.click(screen.getByTestId('export-reveal-btn'));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(absWav));
    r2.unmount();

    // 3. Generic { ok: false, error: 'path_not_allowed' } fallback -> Copy path with the host error
    const refusedRevealSpy = vi.fn(async () => ({ ok: false, error: 'path_not_allowed' }));
    window.domios = { revealPath: refusedRevealSpy };
    const r3 = render(
      <ExportSheet
        open
        doc={doc}
        onClose={() => {}}
        onExport={async () => ({ ok: true, message: 'Exported to exports/demo.wav', absolutePath: absWav })}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Export WAV' }));
    fireEvent.click(await screen.findByTestId('export-reveal-btn'));
    await waitFor(() => expect(screen.getByTestId('export-reveal-btn').textContent).toContain('Copy path'));
    expect(screen.getByTestId('export-status').textContent).toContain('path_not_allowed');
    r3.unmount();

    // 4. Missing API -> Copy path immediately
    delete (window as { domios?: unknown }).domios;
    const r4 = render(
      <ExportSheet
        open
        doc={doc}
        onClose={() => {}}
        onExport={async () => ({ ok: true, message: 'Exported to exports/demo.wav', absolutePath: absWav })}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Export WAV' }));
    const btn4 = await screen.findByTestId('export-reveal-btn');
    expect(btn4.textContent).toContain('Copy path');
    fireEvent.click(btn4);
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(absWav));
    r4.unmount();

    // 5. isRemoteMesh: true -> Copy path immediately without calling revealPath
    const meshSpy = vi.fn(async () => ({ ok: false, error: 'reveal_local_only' }));
    window.domios = { isRemoteMesh: true, revealPath: meshSpy };
    const r5 = render(
      <ExportSheet
        open
        doc={doc}
        onClose={() => {}}
        onExport={async () => ({ ok: true, message: 'Exported to exports/demo.wav', absolutePath: absWav })}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Export WAV' }));
    const btn5 = await screen.findByTestId('export-reveal-btn');
    expect(btn5.textContent).toContain('Copy path');
    expect(meshSpy).not.toHaveBeenCalled();
    r5.unmount();
  });

  it('App render line in Inspector shows Show in folder for latest mix.wav and falls back to Copy path', async () => {
    const doc = makeFixtureDoc('demo', 'Demo Track');
    doc.revision = 5;
    const renderRoot = '/var/studio/renders';
    const expectedMixPath = '/var/studio/renders/demo/5/mix.wav';

    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });

    const mockFetch = () =>
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith('./api/projects') || url.endsWith('/api/projects')) {
          return new Response(JSON.stringify({ projects: [{ slug: 'demo', title: 'Demo Track', revision: 5 }] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (url.endsWith('projects/demo/info')) {
          return new Response(
            JSON.stringify({
              project: 'demo',
              revision: 5,
              lastSavedRevision: 5,
              renderStatus: 'current',
              latestRender: { revision: 5, path: 'demo/5/mix.wav' },
              link: { renderRoot },
              pins: [],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (url.endsWith('projects/demo')) {
          return new Response(JSON.stringify(doc), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return new Response(JSON.stringify({ renders: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      });

    localStorage.setItem('aus.visible-panels:demo', JSON.stringify({ right: true }));
    // 1. Local desktop: revealPath called only from click, then falls back on { ok: false }
    const revealSpy = vi
      .fn()
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ ok: false, error: 'path_not_allowed' });
    window.domios = { revealPath: revealSpy };
    mockFetch();
    localStorage.setItem('aus.active-project', 'demo');

    const { unmount } = render(<App panels={libraryUiModule.panels} />);

    const renderBtn = await screen.findByTestId('render-reveal-btn');
    expect(screen.getByTestId('render-mix-line').textContent).toContain('mix.wav');
    expect(renderBtn.textContent).toContain('Show in folder');
    expect(revealSpy).not.toHaveBeenCalled();

    // First click succeeds
    fireEvent.click(renderBtn);
    await waitFor(() => expect(revealSpy).toHaveBeenCalledWith(expectedMixPath));
    expect(screen.getByTestId('render-reveal-btn').textContent).toContain('Show in folder');

    // Second click fails with { ok: false } -> switches to Copy path with no raw error
    fireEvent.click(screen.getByTestId('render-reveal-btn'));
    await waitFor(() => expect(screen.getByTestId('render-reveal-btn').textContent).toContain('Copy path'));
    expect(screen.getByTestId('render-mix-line').textContent).toContain('path_not_allowed');

    // Clicking Copy path copies absolute mix.wav path
    fireEvent.click(screen.getByTestId('render-reveal-btn'));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(expectedMixPath));
    unmount();

    // 2. Missing revealPath API -> Copy path immediately
    delete (window as { domios?: unknown }).domios;
    render(<App panels={libraryUiModule.panels} />);
    const copyBtn = await screen.findByTestId('render-reveal-btn');
    expect(copyBtn.textContent).toContain('Copy path');
    fireEvent.click(copyBtn);
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(expectedMixPath));
  });
});
