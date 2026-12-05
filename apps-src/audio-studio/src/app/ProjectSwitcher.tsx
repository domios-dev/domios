import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { IconCheck, IconChevronDown, IconSearch } from '@tabler/icons-react';
import type { ProjectSummary } from './api';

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
        close();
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
  }, [open, close]);

  const triggerLabel = activeItem ? activeItem.title : activeTitle || 'No project';

  return (
    <div ref={containerRef} className="relative inline-flex items-center" data-testid="project-switcher">
      <button
        type="button"
        className="aus-switcher-trigger"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label="Switch project"
        data-testid="project-switcher-trigger"
        onClick={() => { if (open) close(); else { setOpen(true); onOpen?.(); } }}
      >
        <span className="min-w-0 truncate">{triggerLabel}</span>
        <IconChevronDown size={14} stroke={1.75} className="aus-muted shrink-0" aria-hidden="true" />
      </button>

      {open && (
        <div
          role="dialog"
          aria-label="Projects"
          data-testid="project-switcher-popover"
          className="aus-popover left-0 w-72"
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
                return (
                  <button
                    key={p.slug}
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
                    {p.revision > 0 && (
                      <span className="aus-muted aus-mono shrink-0 text-[11px]">rev {p.revision}</span>
                    )}
                  </button>
                );
              })
            )}
          </div>
        </div>
      )}
    </div>
  );
}
