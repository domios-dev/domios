// @vitest-environment happy-dom
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { createFixtureDoc } from '../domains/arrange/test-helpers';
import { App } from './App';
import { defaultExportPath } from './ExportSheet';

afterEach(() => { cleanup(); vi.restoreAllMocks(); localStorage.clear(); delete window.domios; });

it('uses a safe title for the default output name', () => {
  expect(defaultExportPath('Signal Forge — Master', 'signal-forge-voice')).toBe('exports/Signal Forge — Master.wav');
  expect(defaultExportPath('  ../bad:name?  ', 'demo')).toBe('exports/.. bad name.wav');
  expect(defaultExportPath('CON', 'demo')).toBe('exports/demo.wav');
  expect(defaultExportPath('CON', 'con')).toBe('exports/audio-export.wav');
});

it('shows and copies the absolute export path, exposes the host refusal, and offers the exact download', async () => {
  const doc = createFixtureDoc({ title: 'Signal Forge — Master' });
  const absolute = 'C:\\Users\\User\\Audio\\exports\\Signal Forge — Master.wav';
  const writeText = vi.fn(async () => {});
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
  window.domios = { revealPath: vi.fn(async () => ({ ok: false, error: 'path_not_allowed', message: 'Outside app roots' })) };
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.endsWith('/projects')) return Response.json({ projects: [{ slug: doc.slug, title: doc.title, revision: doc.revision }] });
    if (url.endsWith('/projects/demo')) return Response.json(doc);
    if (url.endsWith('/renders')) return Response.json({ renders: [] });
    if (url.endsWith('/export') && init?.method === 'POST') {
      expect(JSON.parse(String(init.body)).out).toBe('exports/Signal Forge — Master.wav');
      return Response.json({ out: 'exports/Signal Forge — Master.wav', absolutePath: absolute, downloadId: 'ticket-1' });
    }
    return Response.json({ error: 'not_found' }, { status: 404 });
  });
  localStorage.setItem('aus.active-project', 'demo');
  render(<App />);
  const open = await screen.findByRole('button', { name: 'Export' });
  await waitFor(() => expect(open.getAttribute('aria-disabled')).not.toBe('true'));
  fireEvent.click(open);
  expect(screen.getByRole('textbox', { name: 'Output file' })).toHaveProperty('value', 'exports/Signal Forge — Master.wav');
  fireEvent.click(screen.getByRole('button', { name: 'Export WAV' }));
  expect(await screen.findByText(`Exported to ${absolute}`)).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Download WAV' }).getAttribute('href')).toBe('./api/projects/demo/exports/ticket-1');
  fireEvent.click(screen.getByRole('button', { name: 'Show in folder' }));
  expect(await screen.findByText(/path_not_allowed.*Outside app roots/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Copy path' }));
  await waitFor(() => expect(writeText).toHaveBeenCalledWith(absolute));
});

it('shows plain-text host Ask guidance on clipping without an in-app Ask button', async () => {
  const doc = createFixtureDoc({ title: 'Hot Mix' });
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.endsWith('/projects')) return Response.json({ projects: [{ slug: doc.slug, title: doc.title, revision: doc.revision }] });
    if (url.endsWith('/projects/demo')) return Response.json(doc);
    if (url.endsWith('/renders')) return Response.json({ renders: [{ revision: doc.revision, loudnessLufs: -7.5, peakDbfs: 0.8 }] });
    return Response.json({});
  });
  localStorage.setItem('aus.active-project', 'demo');
  render(<App />);
  const open = await screen.findByRole('button', { name: 'Export' });
  await waitFor(() => expect(open.getAttribute('aria-disabled')).not.toBe('true'));
  fireEvent.click(open);
  expect(await screen.findByText('Peaks go above 0 dBFS, so this export will clip. Press Ctrl+Shift+A to ask about it.')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Ask to fix level' })).toBeNull();
});
