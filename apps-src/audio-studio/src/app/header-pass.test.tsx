// @vitest-environment happy-dom
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { createFixtureDoc } from '../domains/arrange/test-helpers';
import { ExportSheet, withExportExtension, type ExportOptions } from './ExportSheet';
import { ProjectSwitcher } from './ProjectSwitcher';

afterEach(() => { cleanup(); vi.restoreAllMocks(); delete window.domios; });

it('offers only WAV and stems to a server that reports no export capabilities', () => {
  render(<ExportSheet open doc={createFixtureDoc()} onClose={() => {}} onExport={vi.fn()} capabilities={null} />);
  expect(screen.queryByRole('radiogroup', { name: 'Format' })).toBeNull();
  expect(screen.getByRole('radiogroup', { name: 'Bit depth' })).toBeTruthy();
  expect(screen.getByText(/^Stems ·/)).toBeTruthy();
  expect(screen.queryByText('MIDI')).toBeNull();
  expect(screen.getByRole('button', { name: /Export WAV/ })).toBeTruthy();
});

it('exports FLAC with stems and MIDI, renaming the file and hiding the WAV bit depth', async () => {
  const onExport = vi.fn(async (_: ExportOptions) => ({ ok: true, message: 'Exported' }));
  render(<ExportSheet open doc={createFixtureDoc({ title: 'Solar Drift' })} onClose={() => {}} onExport={onExport}
    capabilities={{ wav: true, flac: true, mp3: true, stems: true, midi: true }} />);
  fireEvent.click(screen.getByRole('radio', { name: 'FLAC' }));
  expect(screen.queryByRole('radiogroup', { name: 'Bit depth' })).toBeNull();
  expect((screen.getByRole('textbox', { name: 'Output file' }) as HTMLInputElement).value).toBe('exports/Solar Drift.flac');
  fireEvent.click(screen.getByRole('checkbox', { name: /Stems/ }));
  fireEvent.click(screen.getByRole('checkbox', { name: /MIDI/ }));
  fireEvent.click(screen.getByRole('button', { name: /Export FLAC/ }));
  await waitFor(() => expect(onExport).toHaveBeenCalledTimes(1));
  expect(onExport.mock.calls[0][0]).toEqual({ out: 'exports/Solar Drift.flac', format: 'flac', bits: 24, stems: true, midi: true });
});

it('keeps a typed name when the format changes', () => {
  expect(withExportExtension('exports/mix.wav', 'mp3')).toBe('exports/mix.mp3');
  expect(withExportExtension('exports/mix', 'flac')).toBe('exports/mix.flac');
});

it('names the project, shows when each one changed, and reveals or copies its folder', async () => {
  const revealPath = vi.fn(async () => ({ ok: true }));
  window.domios = { revealPath };
  const writeText = vi.fn(async () => {});
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
  const onSelect = vi.fn();
  const dir = 'C:\\Users\\User\\AppData\\Local\\audio-studio\\projects\\neon';
  render(<ProjectSwitcher activeSlug="solar" onSelectProject={onSelect} projects={[
    { slug: 'solar', title: 'Solar Drift', revision: 152, updatedAt: Date.now() - 5 * 60_000 },
    { slug: 'neon', title: 'Neon Horizon', revision: 84, updatedAt: Date.now() - 3 * 3_600_000, dir },
  ]} />);
  const trigger = screen.getByTestId('project-switcher-trigger');
  expect(trigger.textContent).toContain('Project');
  expect(trigger.textContent).toContain('Solar Drift');
  fireEvent.click(trigger);
  const times = screen.getAllByTestId('project-updated').map((time) => time.textContent);
  expect(times).toEqual(['5m ago', '3h ago']);
  expect(screen.getByRole('dialog', { name: 'Projects' }).textContent).not.toContain('rev');
  // A project without a known folder gets no ⋯ menu.
  expect(screen.getAllByTestId('project-more')).toHaveLength(1);
  fireEvent.click(screen.getByRole('button', { name: 'More for Neon Horizon' }));
  fireEvent.click(screen.getByRole('menuitem', { name: 'Copy path' }));
  await waitFor(() => expect(writeText).toHaveBeenCalledWith(dir));
  expect(await screen.findByText('Path copied')).toBeTruthy();
  fireEvent.click(screen.getByRole('menuitem', { name: 'Show in folder' }));
  await waitFor(() => expect(revealPath).toHaveBeenCalledWith(dir));
  expect(onSelect).not.toHaveBeenCalled();
});
