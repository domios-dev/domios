// @vitest-environment happy-dom
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { computeAccessibleName } from 'dom-accessibility-api';
import { afterEach, expect, it, vi } from 'vitest';
import { createFixtureDoc } from '../domains/arrange/test-helpers';
import { App } from './App';
import { RevealPathButton } from './ExportSheet';

const interactive = 'button, input:not([type="hidden"]), select, textarea, a[href], summary, [role="button"], [role="tab"], [role="option"], [role="radio"], [role="checkbox"], [role="switch"], [role="slider"], [role="menuitem"]';
function expectNamed(root: HTMLElement) {
  const unnamed = Array.from(root.querySelectorAll<HTMLElement>(interactive)).filter((node) => {
    if (node.closest('[hidden], [aria-hidden="true"]') || getComputedStyle(node).display === 'none') return false;
    // Tooltips are not a substitute for an accessible label in this product.
    const title = node.getAttribute('title');
    node.removeAttribute('title');
    const name = computeAccessibleName(node).trim();
    if (title !== null) node.setAttribute('title', title);
    return !name;
  });
  expect(unnamed.map((node) => node.outerHTML)).toEqual([]);
}
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); localStorage.clear(); window.history.replaceState({}, '', '/'); });

it('names interactive controls and identifies regions as app panels and sheets open', async () => {
  const doc = createFixtureDoc();
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.endsWith('/projects')) return Response.json({ projects: [{ slug: doc.slug, title: doc.title, revision: doc.revision, dir: '/ws/projects/demo' }] });
    if (url.endsWith('/config')) return Response.json({ ok: true, configPath: '/ws/aus.config.json', workspaceDir: '/ws', projectsRoot: './projects', projectsDir: '/ws/projects', projectsDirPinned: false });
    if (url.endsWith('/projects/demo')) return Response.json(doc);
    if (url.endsWith('/renders')) return Response.json({ renders: [42, 41].map((revision) => ({ schema: 'aus.render/1', project: 'demo', revision, path: `demo/${revision}/mix.wav`, durationSec: 32, sampleRate: 48000, bitDepth: 24, loudnessLufs: -14, peakDbfs: -1, stems: [], renderedAt: '', sha256: 'a' })) });
    if (url.includes('/log?')) return Response.json({ entries: [{ entryId: 'edit1', revision: 42, actor: { kind: 'agent' }, summary: 'Updated tone', changedIds: ['clip1'] }] });
    if (url.endsWith('/analysis.json')) return Response.json({ error: 'not_found' }, { status: 404 });
    if (url.includes('/peaks')) return Response.json({ peaks: [[-0.2, 0.2]] });
    if (url.includes('/transients')) return Response.json({ onsets: [] });
    return Response.json({});
  });
  localStorage.setItem('aus.active-project', 'demo');
  const { container } = render(<App />);
  await screen.findByRole('button', { name: 'Switch project' });
  expect(screen.queryByRole('button', { name: 'Ask' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Questions' })).toBeNull();
  await waitFor(() => expect(container.querySelector('[data-agent-id="timeline"]')).not.toBeNull());
  expectNamed(container);
  for (const id of ['timeline', 'lanes', 'track:lane1', 'track:lane2', 'transport', 'app-header']) expect(container.querySelector(`[data-agent-id="${id}"]`)).not.toBeNull();

  await screen.findByTestId('ab-segment');
  expect(container.querySelector('[data-agent-id="revisions"]')).not.toBeNull();
  expect(screen.getByTestId('ab-side-a').textContent).toContain('rev 41');
  expect(screen.getByTestId('ab-side-b').textContent).toContain('rev 42');
  fireEvent.click(screen.getByRole('button', { name: 'Switch project' }));
  expectNamed(container);
  fireEvent.click(screen.getByRole('button', { name: `More for ${doc.title}` }));
  expectNamed(container);
  fireEvent.click(screen.getByRole('menuitem', { name: 'Delete project' }));
  expect(screen.getByRole('alertdialog', { name: `Delete ${doc.title}` })).toBeTruthy();
  expectNamed(container);
  fireEvent.keyDown(window, { key: 'Escape' });
  fireEvent.click(screen.getByRole('button', { name: 'Switch project' }));

  for (const key of ['1', '2', '3']) fireEvent.keyDown(window, { key, altKey: true });
  expect(container.querySelector('[data-agent-id="library"]')).not.toBeNull();
  expect(container.querySelector('[data-agent-id="inspector"]')).not.toBeNull();
  for (const id of ['sample:smp3', 'media:smp3', 'instrument:ins2', 'pattern:pat1', 'section:sec1', 'clip:clip1']) expect(container.querySelector(`[data-agent-id="${id}"]`)).not.toBeNull();
  expectNamed(container);
  expect(screen.getByRole('button', { name: 'Mute Bass' }).getAttribute('aria-pressed')).toBe('false');
  expect(screen.getByRole('button', { name: 'Solo Bass' }).getAttribute('aria-pressed')).toBe('false');
  expect(container.querySelector('[data-agent-id="clip:clip1"]')?.getAttribute('aria-label')).toMatch(/unselected, bar 1$/);
  // The lean surface supplies no app context menus; Settings opens its right-side sheet.
  fireEvent.contextMenu(container.querySelector('[data-agent-id="timeline"]')!);
  fireEvent.contextMenu(container.querySelector('[data-agent-id="track:lane1"]')!);
  expect(screen.queryByRole('menu')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
  await waitFor(() => expect(container.querySelector('[data-agent-id="settings-sheet"]')).not.toBeNull());
  expectNamed(container);
  fireEvent.keyDown(window, { key: 'Escape' });
  expect(container.querySelector('[data-agent-id="settings-sheet"]')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Select track Bass' }));
  expect(container.querySelector('[data-agent-id="inspector-mix"]')).not.toBeNull();
  expectNamed(container);
  const tabs = within(screen.getByRole('tablist', { name: 'Editor tabs' })).getAllByRole('tab');
  const editorIds: string[] = [];
  for (const tab of tabs) { fireEvent.click(tab); expectNamed(container); const editor = container.querySelector('[data-agent-id^="editor:"]'); if (editor) editorIds.push(editor.getAttribute('data-agent-id')!); }
  expect(editorIds.sort()).toEqual(['editor:analysis', 'editor:instrument', 'editor:piano-roll', 'editor:sample']);
  fireEvent.click(screen.getByRole('tab', { name: 'Changes' }));
  await waitFor(() => expect(container.querySelector('[data-agent-id="change:edit1"]')).not.toBeNull());
  expect(container.querySelector('[data-agent-id="changes"]')).not.toBeNull();
  expectNamed(container);
  fireEvent.click(screen.getByRole('button', { name: 'Export' }));
  expect(container.querySelector('[data-agent-id="export-sheet"]')).not.toBeNull();
  expectNamed(container);
  fireEvent.keyDown(window, { key: 'Escape' });
});

it('keeps bare lane deep links working with canonical lane region IDs', async () => {
  const doc = createFixtureDoc();
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.endsWith('/projects')) return Response.json({ projects: [{ slug: doc.slug, title: doc.title, revision: doc.revision, dir: '/ws/projects/demo' }] });
    if (url.endsWith('/config')) return Response.json({ ok: true, configPath: '/ws/aus.config.json', workspaceDir: '/ws', projectsRoot: './projects', projectsDir: '/ws/projects', projectsDirPinned: false });
    if (url.endsWith('/projects/demo')) return Response.json(doc);
    if (url.endsWith('/renders')) return Response.json({ renders: [] });
    return Response.json({});
  });
  window.history.replaceState({}, '', '/?project=demo&target=lane1');
  const { container } = render(<App />);
  await waitFor(() => expect(container.querySelector('[data-agent-id="track:lane1"]')?.getAttribute('data-aus-target')).toBe('true'));
});


it('retains the backend reason for a failed owner render', async () => {
  const doc = createFixtureDoc();
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.endsWith('/projects')) return Response.json({ projects: [{ slug: doc.slug, title: doc.title, revision: doc.revision, dir: '/ws/projects/demo' }] });
    if (url.endsWith('/config')) return Response.json({ ok: true, configPath: '/ws/aus.config.json', workspaceDir: '/ws', projectsRoot: './projects', projectsDir: '/ws/projects', projectsDirPinned: false });
    if (url.endsWith('/projects/demo')) return Response.json(doc);
    if (url.endsWith('/renders')) return Response.json({ renders: [] });
    if (url.endsWith('/render') && init?.method === 'POST') return Response.json({ message: 'Disk is full' }, { status: 500 });
    return Response.json({ error: 'not_found' }, { status: 404 });
  });
  localStorage.setItem('aus.active-project', 'demo');
  render(<App />);
  fireEvent.click(await screen.findByRole('button', { name: 'Render' }));
  await waitFor(() => expect(fetchMock.mock.calls.some(([input, init]) => String(input).endsWith('/render') && init?.method === 'POST')).toBe(true));
  const alert = await screen.findByRole('alert');
  expect(alert.textContent).toContain("Couldn't render the mix.");
  expect(alert.closest('[data-testid="studio-topbar"]')).toBeTruthy();
  expect(within(alert).getByRole('button', { name: 'Retry' }).className).toContain('aus-btn-quiet');
  expect(within(alert).getByText('Details').closest('details')?.open).toBe(false);
  expect(alert.textContent).toContain('Disk is full');
});


it('does not claim a path was copied when clipboard access fails', async () => {
  vi.stubGlobal('navigator', { clipboard: { writeText: vi.fn().mockRejectedValue(new Error('denied')) } });
  render(<RevealPathButton filePath="/scratch/mix.wav" />);
  fireEvent.click(screen.getByRole('button', { name: 'Copy path' }));
  expect(await screen.findByText('Could not copy the path.')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Copied' })).toBeNull();
  vi.unstubAllGlobals();
});


it('identifies the lanes region in an empty project', async () => {
  const doc = createFixtureDoc({ lanes: [], clips: [] });
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.endsWith('/projects')) return Response.json({ projects: [{ slug: doc.slug, title: doc.title, revision: doc.revision, dir: '/ws/projects/demo' }] });
    if (url.endsWith('/config')) return Response.json({ ok: true, configPath: '/ws/aus.config.json', workspaceDir: '/ws', projectsRoot: './projects', projectsDir: '/ws/projects', projectsDirPinned: false });
    if (url.endsWith('/projects/demo')) return Response.json(doc);
    if (url.endsWith('/renders')) return Response.json({ renders: [] });
    return Response.json({ error: 'not_found' }, { status: 404 });
  });
  localStorage.setItem('aus.active-project', 'demo');
  const { container } = render(<App />);
  await waitFor(() => expect(container.querySelector('[data-agent-id="lanes"]')).not.toBeNull());
  expect(screen.getByText('Add a sample to start.')).toBeTruthy();
  const picker = vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(() => {});
  fireEvent.click(screen.getByRole('button', { name: 'Add sample' }));
  expect(picker).toHaveBeenCalledOnce();
  expect(container.querySelector('[data-agent-id="library"]')).not.toBeNull();
  expect(screen.queryByTestId('ab-segment')).toBeNull();
  expectNamed(container);
});
