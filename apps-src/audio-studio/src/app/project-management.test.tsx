// @vitest-environment happy-dom
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFixtureDoc } from '../domains/arrange/test-helpers';
import { App } from './App';
import { ProjectSwitcher } from './ProjectSwitcher';
import { SettingsSheet } from './SettingsSheet';
import { WebAudioEngine } from './transport/audio-engine';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
  window.history.replaceState({}, '', '/');
});

describe('ProjectSwitcher inline delete confirmation', () => {
  it('shows Delete project in the row menu, cancels cleanly, handles Escape order, and disables while deleting', async () => {
    let resolveDelete!: () => void;
    const onDeleteProject = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveDelete = resolve;
        }),
    );
    render(
      <ProjectSwitcher
        activeSlug="solar"
        onSelectProject={vi.fn()}
        onDeleteProject={onDeleteProject}
        projects={[
          { slug: 'solar', title: 'Solar Drift', revision: 4 },
          { slug: 'neon', title: 'Neon Horizon', revision: 2, dir: '/ws/projects/neon' },
        ]}
      />,
    );

    fireEvent.click(screen.getByTestId('project-switcher-trigger'));
    // Both rows have ⋯ when onDeleteProject is supplied, even without dir.
    expect(screen.getAllByTestId('project-more')).toHaveLength(2);

    fireEvent.click(screen.getByRole('button', { name: 'More for Solar Drift' }));
    const menu = screen.getByRole('menu', { name: 'Solar Drift actions' });
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Delete project' }));

    const confirm = screen.getByRole('alertdialog', { name: 'Delete Solar Drift' });
    // Cancel keeps the project and never calls onDeleteProject.
    fireEvent.click(within(confirm).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(onDeleteProject).not.toHaveBeenCalled();

    // Escape closes inline confirm first, then menu, then switcher popover.
    fireEvent.click(screen.getByRole('button', { name: 'More for Neon Horizon' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete project' }));
    expect(screen.getByRole('alertdialog', { name: 'Delete Neon Horizon' })).toBeTruthy();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.getByTestId('project-switcher-popover')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'More for Neon Horizon' }));
    expect(screen.getByRole('menu', { name: 'Neon Horizon actions' })).toBeTruthy();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(screen.getByTestId('project-switcher-popover')).toBeTruthy();

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('project-switcher-popover')).toBeNull();

    // Confirm disables buttons while deleting.
    fireEvent.click(screen.getByTestId('project-switcher-trigger'));
    fireEvent.click(screen.getByRole('button', { name: 'More for Solar Drift' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete project' }));
    const activeConfirm = screen.getByRole('alertdialog', { name: 'Delete Solar Drift' });
    fireEvent.click(within(activeConfirm).getByRole('button', { name: 'Delete project' }));

    expect(onDeleteProject).toHaveBeenCalledWith('solar');
    expect((within(activeConfirm).getByRole('button', { name: 'Cancel' }) as HTMLButtonElement).disabled).toBe(true);
    expect((within(activeConfirm).getByRole('button', { name: 'Deleting…' }) as HTMLButtonElement).disabled).toBe(true);

    resolveDelete();
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  });
});

describe('SettingsSheet Projects folder field', () => {
  const baseConfig = {
    ok: true as const,
    configPath: '/data/aus.config.json',
    workspaceDir: '/data',
    projectsRoot: './projects',
    projectsDir: '/data/projects',
    projectsDirPinned: false,
  };

  it('commits on Enter and blur, reverts on Escape without closing Settings, and displays In use path', async () => {
    const onClose = vi.fn();
    const onCommit = vi.fn(async () => {});
    render(
      <SettingsSheet
        open
        config={baseConfig}
        onClose={onClose}
        onCommitProjectsRoot={onCommit}
      />,
    );

    const input = screen.getByRole('textbox', { name: 'Projects folder' }) as HTMLInputElement;
    expect(input.value).toBe('./projects');
    expect(input.getAttribute('placeholder')).toBe('./projects');
    expect(screen.getByTestId('settings-projects-in-use').textContent).toContain('/data/projects');

    // Escape reverts draft without closing Settings.
    fireEvent.change(input, { target: { value: './typed-draft' } });
    expect(input.value).toBe('./typed-draft');
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(input.value).toBe('./projects');
    expect(onClose).not.toHaveBeenCalled();
    expect(onCommit).not.toHaveBeenCalled();

    // Enter commits once (even when input is focused and blurs).
    input.focus();
    fireEvent.change(input, { target: { value: './songs' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(onCommit).toHaveBeenCalledTimes(1));
    expect(onCommit).toHaveBeenCalledWith('./songs');

    // Blur commits trimmed value (blank resets to './projects').
    onCommit.mockClear();
    fireEvent.change(input, { target: { value: '/tmp/custom-root' } });
    fireEvent.blur(input);
    await waitFor(() => expect(onCommit).toHaveBeenCalledWith('/tmp/custom-root'));

    // Escape outside the input closes Settings.
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('renders read-only with pin note when projectsDirPinned is true and displays inline errors', () => {
    render(
      <SettingsSheet
        open
        config={{ ...baseConfig, projectsDir: '/pinned/audio', projectsDirPinned: true }}
        error="Invalid aus.config.json"
        onClose={vi.fn()}
        onCommitProjectsRoot={vi.fn()}
      />,
    );

    const input = screen.getByRole('textbox', { name: 'Projects folder' }) as HTMLInputElement;
    expect(input.disabled).toBe(true);
    expect(input.value).toBe('/pinned/audio');
    expect(screen.getByText(/set when the studio started/i)).toBeTruthy();
    expect(screen.queryByTestId('settings-projects-in-use')).toBeNull();
    expect(screen.getByRole('alert').textContent).toContain('Invalid aus.config.json');
  });
});

describe('App project delete and live Projects folder lifecycle', () => {
  it('leaves the open project cleanly on delete and surfaces 409 project_in_use without leaving', async () => {
    const demoDoc = createFixtureDoc({ slug: 'demo', title: 'Demo Track' });
    const otherDoc = createFixtureDoc({ slug: 'other', title: 'Other Track' });
    let projectsList = [
      { slug: 'demo', title: 'Demo Track', revision: demoDoc.revision, dir: '/ws/projects/demo' },
      { slug: 'other', title: 'Other Track', revision: otherDoc.revision, dir: '/ws/projects/other' },
    ];
    let refuseDemoDelete = true;
    const uiStatePuts: Array<{ lastProject: string | null }> = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.endsWith('/projects') && method === 'GET') return Response.json({ projects: projectsList });
      if (url.endsWith('/projects/demo') && method === 'GET') return Response.json(demoDoc);
      if (url.endsWith('/projects/demo') && method === 'DELETE') {
        if (refuseDemoDelete) {
          return Response.json(
            { error: 'project_in_use', message: 'Project has pinned or active renders.' },
            { status: 409 },
          );
        }
        projectsList = projectsList.filter((p) => p.slug !== 'demo');
        return Response.json({ deleted: 'demo' });
      }
      if (url.endsWith('/ui-state') && method === 'GET') return Response.json({ lastProject: 'demo' });
      if (url.endsWith('/ui-state') && method === 'PUT') {
        uiStatePuts.push(JSON.parse(String(init?.body ?? '{}')));
        return Response.json({ lastProject: null });
      }
      if (url.endsWith('/renders')) return Response.json({ renders: [] });
      return Response.json({});
    });

    const engine = new WebAudioEngine();
    const stopSpy = vi.spyOn(engine, 'stop');
    localStorage.setItem('aus.active-project', 'demo');
    const { container } = render(<App audioEngine={engine} />);

    await waitFor(() => expect(container.querySelector('[data-agent-id="timeline"]')).not.toBeNull());
    stopSpy.mockClear();
    uiStatePuts.length = 0;

    // 1. 409 refusal surfaces inline and keeps the open project intact.
    fireEvent.click(screen.getByTestId('project-switcher-trigger'));
    fireEvent.click(screen.getByRole('button', { name: 'More for Demo Track' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete project' }));
    const confirm = screen.getByRole('alertdialog', { name: 'Delete Demo Track' });
    fireEvent.click(within(confirm).getByRole('button', { name: 'Delete project' }));

    expect((await screen.findByTestId('project-delete-error')).textContent).toBe(
      'Project has pinned or active renders.',
    );
    expect(container.querySelector('[data-agent-id="timeline"]')).not.toBeNull();
    expect(localStorage.getItem('aus.active-project')).toBe('demo');
    expect(uiStatePuts.some((p) => p.lastProject === null)).toBe(false);

    // 2. Successful delete of active project stops playback, reloads list, and leaves cleanly.
    refuseDemoDelete = false;
    fireEvent.click(within(confirm).getByRole('button', { name: 'Delete project' }));

    await waitFor(() => expect(container.querySelector('[data-agent-id="timeline"]')).toBeNull());
    expect(stopSpy).toHaveBeenCalled();
    expect(localStorage.getItem('aus.active-project')).toBeNull();
    await waitFor(() => expect(uiStatePuts.some((p) => p.lastProject === null)).toBe(true));
    expect(screen.getByText('Select a project to begin')).toBeTruthy();
    expect(screen.queryByRole('option', { name: /Demo Track/ })).toBeNull();
    expect(screen.getByRole('option', { name: /Other Track/ })).toBeTruthy();
  });

  it('switches Projects folder via Settings (Ctrl+,), reloads list, and closes open project even with same slug', async () => {
    const oldDemoDoc = createFixtureDoc({ slug: 'demo', title: 'Old Folder Demo' });
    let configState = {
      ok: true,
      configPath: '/ws/aus.config.json',
      workspaceDir: '/ws',
      projectsRoot: './projects',
      projectsDir: '/ws/projects',
      projectsDirPinned: false,
    };
    let projectsList = [
      { slug: 'demo', title: 'Old Folder Demo', revision: 1, dir: '/ws/projects/demo' },
    ];
    const uiStatePuts: Array<{ lastProject: string | null }> = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.endsWith('/config') && method === 'GET') return Response.json(configState);
      if (url.endsWith('/config') && method === 'PATCH') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { projectsRoot: string };
        configState = {
          ...configState,
          projectsRoot: body.projectsRoot,
          projectsDir: body.projectsRoot.startsWith('/') ? body.projectsRoot : `/ws/${body.projectsRoot.replace(/^\.\//, '')}`,
        };
        // New folder also happens to have a 'demo' slug — the open project from the old folder must still close.
        projectsList = [
          { slug: 'demo', title: 'New Folder Demo', revision: 0, dir: `${configState.projectsDir}/demo` },
        ];
        return Response.json(configState);
      }
      if (url.endsWith('/projects') && method === 'GET') return Response.json({ projects: projectsList });
      if (url.endsWith('/projects/demo') && method === 'GET') return Response.json(oldDemoDoc);
      if (url.endsWith('/ui-state') && method === 'GET') return Response.json({ lastProject: 'demo' });
      if (url.endsWith('/ui-state') && method === 'PUT') {
        uiStatePuts.push(JSON.parse(String(init?.body ?? '{}')));
        return Response.json({ lastProject: null });
      }
      if (url.endsWith('/renders')) return Response.json({ renders: [] });
      return Response.json({});
    });

    const engine = new WebAudioEngine();
    const stopSpy = vi.spyOn(engine, 'stop');
    localStorage.setItem('aus.active-project', 'demo');
    const { container } = render(<App audioEngine={engine} />);

    await waitFor(() => expect(container.querySelector('[data-agent-id="timeline"]')).not.toBeNull());
    stopSpy.mockClear();
    uiStatePuts.length = 0;

    // Open Settings via Ctrl+, (e.code === 'Comma').
    fireEvent.keyDown(window, { key: ',', code: 'Comma', ctrlKey: true });
    const sheet = await screen.findByTestId('settings-sheet');
    const input = await within(sheet).findByRole('textbox', { name: 'Projects folder' }) as HTMLInputElement;
    await waitFor(() => expect(input.disabled).toBe(false));
    expect(screen.getByTestId('settings-projects-in-use').textContent).toContain('/ws/projects');

    fireEvent.change(input, { target: { value: '/external/audio-projects' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    await waitFor(() =>
      expect(screen.getByTestId('settings-projects-in-use').textContent).toContain('/external/audio-projects'),
    );
    await waitFor(() => expect(container.querySelector('[data-agent-id="timeline"]')).toBeNull());
    expect(stopSpy).toHaveBeenCalled();
    expect(localStorage.getItem('aus.active-project')).toBeNull();
    await waitFor(() => expect(uiStatePuts.some((p) => p.lastProject === null)).toBe(true));
    expect(screen.getByText('Select a project to begin')).toBeTruthy();

    // Close Settings and verify switcher reloaded from the new folder.
    fireEvent.click(screen.getByRole('button', { name: 'Close settings' }));
    fireEvent.click(screen.getByTestId('project-switcher-trigger'));
    expect(screen.getByRole('option', { name: /New Folder Demo/ })).toBeTruthy();
  });
});
