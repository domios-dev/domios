import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { IconCheck, IconChevronDown, IconCopy, IconDots, IconFolder, IconFolderOpen, IconSearch } from '@tabler/icons-react';
import type { ProjectSummary } from './api';
import { canRevealPath, copyTextToClipboard, revealPathInFolder } from './domios';
import { formatUpdatedAgo } from './format';

export interface ProjectSwitcherProps {
  projects: readonly ProjectSummary[];
  activeSlug: string | null;
  activeTitle?: string | null;
  onSelectProject: (slug: string) => void;
  onOpen?: () => void;
}

/**
 * Video Studio-style project switcher popover.
 * Replaces the native <select> in the 40px top bar.
 */
export function ProjectSwitcher({
  projects,
  activeSlug,
  activeTitle,
  onSelectProject,
  onOpen,
}: ProjectSwitcherProps): React.ReactElement {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  /** Slug whose ⋯ menu is open, and a short note after an action (Copied, or why the folder could not open). */
  const [menuSlug, setMenuSlug] = useState<string | null>(null);
  const [menuNote, setMenuNote] = useState<string | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);

  const items = useMemo(() => {
    const list = [...projects];
    if (activeSlug && !list.some((p) => p.slug === activeSlug)) {
      list.unshift({ slug: activeSlug, title: activeTitle || activeSlug, revision: 0 });
    }
    return list;
  }, [projects, activeSlug, activeTitle]);

  const activeItem = useMemo(
    () => items.find((p) => p.slug === activeSlug) ?? null,
    [items, activeSlug],
  );

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return items;
    return items.filter(
      (p) => p.title.toLowerCase().includes(q) || p.slug.toLowerCase().includes(q),
    );
  }, [items, search]);

  const close = useCallback(() => {
    setOpen(false);
    setSearch('');
    setMenuSlug(null);
    setMenuNote(null);
  }, []);

  useEffect(() => {
    if (!open) return;
    const raf = window.requestAnimationFrame(() => searchRef.current?.focus());
    return () => window.cancelAnimationFrame(raf);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        // Escape folds an open row menu first, then the switcher.
        if (menuSlug) { setMenuSlug(null); setMenuNote(null); } else close();
      }
    };
    const onPointerDown = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        close();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('mousedown', onPointerDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('mousedown', onPointerDown);
    };
  }, [open, close, menuSlug]);

  const triggerLabel = activeItem ? activeItem.title : activeTitle || 'No project';

  return (
    <div ref={containerRef} className="relative inline-flex items-center" data-testid="project-switcher">
      <button
        type="button"
        className="aus-switcher-trigger"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label="Switch project"
        title={`Project: ${triggerLabel}`}
        data-testid="project-switcher-trigger"
        onClick={() => { if (open) close(); else { setOpen(true); onOpen?.(); } }}
      >
        <IconFolder size={14} stroke={1.75} className="aus-muted shrink-0" aria-hidden="true" />
        <span className="aus-switcher-caption">Project</span>
        <span className="min-w-0 truncate">{triggerLabel}</span>
        <IconChevronDown size={14} stroke={1.75} className="aus-muted shrink-0" aria-hidden="true" />
      </button>

      {open && (
        <div
          role="dialog"
          aria-label="Projects"
          data-testid="project-switcher-popover"
          className="aus-popover left-0 w-80"
        >
          <div className="relative border-b p-2 aus-border">
            <IconSearch
              size={13}
              stroke={1.75}
              className="aus-muted pointer-events-none absolute top-1/2 left-4 -translate-y-1/2"
              aria-hidden="true"
            />
            <input
              ref={searchRef}
              type="text"
              aria-label="Search projects"
              placeholder="Search projects…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="w-full rounded border py-1 pr-2 pl-7 text-xs aus-border"
              style={{
                background: 'var(--ct-surface)',
                color: 'var(--ct-fg)',
              }}
            />
          </div>

          <div className="flex max-h-72 flex-col gap-0.5 overflow-y-auto p-1" role="listbox" aria-label="Project list">
            {filtered.length === 0 ? (
              <div className="aus-muted px-3 py-4 text-center text-xs">
                {items.length === 0 ? 'No projects yet.' : 'No matching projects.'}
              </div>
            ) : (
              filtered.map((p) => {
                const isActive = p.slug === activeSlug;
                const menuOpen = menuSlug === p.slug;
                const dir = p.dir;
                return (
                  <div key={p.slug} className={`aus-project-row${isActive ? ' is-active' : ''}${menuOpen ? ' is-menu-open' : ''}`}>
                    <button
                      type="button"
                      role="option"
                      aria-selected={isActive}
                      data-project-slug={p.slug}
                      className={`aus-popover-row${isActive ? ' is-active' : ''}`}
                      onClick={() => {
                        onSelectProject(p.slug);
                        close();
                      }}
                    >
                      <span
                        className="inline-flex h-4 w-4 shrink-0 items-center justify-center"
                        style={{ color: 'var(--ct-accent)' }}
                        aria-hidden="true"
                      >
                        {isActive ? <IconCheck size={14} stroke={2} /> : null}
                      </span>
                      <span className="min-w-0 flex-1 truncate font-medium">{p.title}</span>
                      {typeof p.updatedAt === 'number' && Number.isFinite(p.updatedAt) && (
                        <time className="aus-muted shrink-0 text-[11px]" dateTime={new Date(p.updatedAt).toISOString()}
                          title={`Updated ${new Date(p.updatedAt).toLocaleString()}`} data-testid="project-updated">
                          {formatUpdatedAgo(p.updatedAt)}
                        </time>
                      )}
                    </button>
                    {dir && (
                      <button
                        type="button"
                        className="aus-project-more"
                        aria-label={`More for ${p.title}`}
                        aria-haspopup="menu"
                        aria-expanded={menuOpen}
                        data-testid="project-more"
                        onClick={() => { setMenuNote(null); setMenuSlug(menuOpen ? null : p.slug); }}
                      >
                        <IconDots size={14} stroke={1.75} aria-hidden="true" />
                      </button>
                    )}
                    {dir && menuOpen && (
                      <div role="menu" aria-label={`${p.title} actions`} className="aus-project-menu" data-testid="project-menu">
                        {canRevealPath() && (
                          <button type="button" role="menuitem" className="aus-popover-row" onClick={() => {
                            void revealPathInFolder(dir).then((res) => {
                              if (res.ok) close();
                              else setMenuNote(`Could not open the folder${res.error ? ` (${res.error})` : ''}. Copy the path instead.`);
                            });
                          }}>
                            <IconFolderOpen size={14} stroke={1.75} className="aus-muted" aria-hidden="true" />
                            <span>Show in folder</span>
                          </button>
                        )}
                        <button type="button" role="menuitem" className="aus-popover-row" onClick={() => {
                          void copyTextToClipboard(dir).then((ok) => setMenuNote(ok ? 'Path copied' : 'Could not copy the path'));
                        }}>
                          <IconCopy size={14} stroke={1.75} className="aus-muted" aria-hidden="true" />
                          <span>Copy path</span>
                        </button>
                        <div className="aus-project-path aus-mono" title={dir}>{dir}</div>
                        {menuNote && <div role="status" className="aus-project-note">{menuNote}</div>}
                      </div>
                    )}
                  </div>
                );
              })
            )}
          </div>
        </div>
      )}
    </div>
  );
}
