import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  IconCheck,
  IconChevronDown,
  IconCopy,
  IconDots,
  IconFolder,
  IconFolderOpen,
  IconPencil,
  IconPlus,
  IconSearch,
  IconTrash,
} from '@tabler/icons-react';
import './ProjectSwitcher.css';
import { ANCHORED_MENU_ATTR, AnchoredRowMenu } from './AnchoredRowMenu';
import { canRevealInFolder, revealPathViaHost } from '../../bridge/domios-bridge';

// ============================================================================
// Public Contracts & Types
// ============================================================================

export type ProjectAttention = 'reply' | 'failed' | null;

export interface ProjectLiveActivity {
  failed?: boolean;
  /** Rendering percentage 0..100 when an export/render is active */
  renderingPct?: number | null;
  /** Number of running generations */
  generatingCount?: number;
  /** Number of active agents editing or working in the project */
  workingAgentsCount?: number;
}

export interface ProjectSwitcherItem {
  slug: string;
  title: string;
  aspectRatio: string;
  durationSec: number;
  updatedAt: string;
  revision?: number;
  /** Absolute project folder, when the server reports it. */
  dir?: string;
  activity?: ProjectLiveActivity | null;
}

export interface ProjectPriorityStatus {
  kind: 'failed' | 'rendering' | 'generating' | 'working';
  label: string;
}

export interface ProjectSwitcherProps {
  projects: readonly ProjectSwitcherItem[];
  activeSlug: string | null;
  attentionBySlug: Readonly<Record<string, ProjectAttention>>;
  onSelectProject: (slug: string) => void;
  onNewProject: () => void;
  onRenameProject: (slug: string, newTitle: string) => void | Promise<void>;
  onDuplicateProject: (slug: string) => void | Promise<void>;
  onDeleteProject: (slug: string) => void | Promise<void>;
  /** Optional callback fired when popover opens to clear background attention dots */
  onClearAttention?: (slugs: string[]) => void;
  /** Enables global Ctrl+P shortcut to toggle the switcher popover (default: true) */
  enableShortcut?: boolean;
  className?: string;
}

export interface EmptyProjectsPageProps {
  projects: readonly ProjectSwitcherItem[];
  attentionBySlug?: Readonly<Record<string, ProjectAttention>>;
  onSelectProject: (slug: string) => void;
  onNewProject: () => void;
  onRenameProject: (slug: string, newTitle: string) => void | Promise<void>;
  onDuplicateProject: (slug: string) => void | Promise<void>;
  onDeleteProject: (slug: string) => void | Promise<void>;
  className?: string;
}

// ============================================================================
// Pure Formatting & Priority Helpers
// ============================================================================

/**
 * Returns at most ONE priority live activity status:
 * "Failed" > "Rendering 40%" > "Generating 3" > "Working · 2 agents" > null when idle.
 */
export function getProjectPriorityActivity(
  activity?: ProjectLiveActivity | null,
): ProjectPriorityStatus | null {
  if (!activity) return null;

  if (activity.failed) {
    return { kind: 'failed', label: 'Failed' };
  }

  if (typeof activity.renderingPct === 'number' && Number.isFinite(activity.renderingPct)) {
    const pct = Math.max(0, Math.min(100, Math.round(activity.renderingPct)));
    return { kind: 'rendering', label: `Rendering ${pct}%` };
  }

  if (typeof activity.generatingCount === 'number' && activity.generatingCount > 0) {
    return { kind: 'generating', label: `Generating ${Math.round(activity.generatingCount)}` };
  }

  if (typeof activity.workingAgentsCount === 'number' && activity.workingAgentsCount > 0) {
    const n = Math.round(activity.workingAgentsCount);
    return {
      kind: 'working',
      label: n === 1 ? 'Working · 1 agent' : `Working · ${n} agents`,
    };
  }

  return null;
}

export function formatProjectDuration(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '0:00';
  const total = Math.floor(sec);
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

export function formatUpdatedAgo(isoTimestamp: string, nowMs = Date.now()): string {
  const ts = Date.parse(isoTimestamp);
  if (!Number.isFinite(ts)) return '';
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diffSec < 60) return 'Just now';
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d ago`;
  const months = Math.floor(days / 30);
  return `${months}mo ago`;
}

export function getBackgroundAttentionKind(
  projects: readonly ProjectSwitcherItem[],
  activeSlug: string | null,
  attentionBySlug: Readonly<Record<string, ProjectAttention>>,
): ProjectAttention {
  let hasReply = false;
  for (const project of projects) {
    if (project.slug === activeSlug) continue;
    const attn = attentionBySlug[project.slug];
    if (attn === 'failed') return 'failed';
    if (attn === 'reply') hasReply = true;
  }
  return hasReply ? 'reply' : null;
}

// ============================================================================
// Shared Project Row Subcomponent (Popover + EmptyProjectsPage)
// ============================================================================

interface ProjectRowProps {
  project: ProjectSwitcherItem;
  isActive: boolean;
  attention: ProjectAttention;
  menuOpen: boolean;
  renaming: boolean;
  confirmingDelete: boolean;
  onSelect: (slug: string) => void;
  onToggleMenu: (slug: string) => void;
  onStartRename: (slug: string) => void;
  onCommitRename: (slug: string, newTitle: string) => void | Promise<void>;
  onCancelInline: () => void;
  onDuplicate: (slug: string) => void | Promise<void>;
  onStartDelete: (slug: string) => void;
  onConfirmDelete: (slug: string) => void | Promise<void>;
  showCheckSlot: boolean;
}

const ProjectRow: React.FC<ProjectRowProps> = ({
  project,
  isActive,
  attention,
  menuOpen,
  renaming,
  confirmingDelete,
  onSelect,
  onToggleMenu,
  onStartRename,
  onCommitRename,
  onCancelInline,
  onDuplicate,
  onStartDelete,
  onConfirmDelete,
  showCheckSlot,
}) => {
  const [draftTitle, setDraftTitle] = useState(project.title);
  const [busy, setBusy] = useState(false);
  const [menuAnchor, setMenuAnchor] = useState<HTMLButtonElement | null>(null);
  const renameInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (renaming) {
      setDraftTitle(project.title);
      window.requestAnimationFrame(() => {
        renameInputRef.current?.focus();
        renameInputRef.current?.select();
      });
    }
  }, [renaming, project.title]);

  const priorityActivity = useMemo(
    () => getProjectPriorityActivity(project.activity),
    [project.activity],
  );
  const updatedAgo = useMemo(() => formatUpdatedAgo(project.updatedAt), [project.updatedAt]);

  if (renaming) {
    const handleRenameSubmit = async (e: React.FormEvent) => {
      e.preventDefault();
      const trimmed = draftTitle.trim();
      if (!trimmed || trimmed === project.title) {
        onCancelInline();
        return;
      }
      setBusy(true);
      try {
        await onCommitRename(project.slug, trimmed);
      } finally {
        setBusy(false);
      }
    };

    return (
      <form className="vs-proj-inline-panel" onSubmit={(e) => void handleRenameSubmit(e)}>
        <input
          ref={renameInputRef}
          type="text"
          aria-label={`Rename ${project.title}`}
          className="vs-input"
          value={draftTitle}
          disabled={busy}
          onChange={(e) => setDraftTitle(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.stopPropagation();
              onCancelInline();
            }
          }}
        />
        <div className="vs-proj-inline-actions">
          <button
            type="button"
            className="vs-btn vs-btn-ghost"
            disabled={busy}
            onClick={onCancelInline}
          >
            Cancel
          </button>
          <button type="submit" className="vs-btn" disabled={busy || !draftTitle.trim()}>
            Save
          </button>
        </div>
      </form>
    );
  }

  if (confirmingDelete) {
    const handleDelete = async () => {
      setBusy(true);
      try {
        await onConfirmDelete(project.slug);
      } finally {
        setBusy(false);
      }
    };

    return (
      <div className="vs-proj-inline-panel" role="alertdialog" aria-label={`Delete ${project.title}`}>
        <p className="vs-proj-confirm-text">
          Delete {project.title}? Its edit, comments, generations and renders are removed.
        </p>
        <div className="vs-proj-inline-actions">
          <button
            type="button"
            className="vs-btn vs-btn-ghost"
            disabled={busy}
            onClick={onCancelInline}
          >
            Cancel
          </button>
          <button
            type="button"
            className="vs-btn vs-destructive-confirm"
            disabled={busy}
            onClick={() => void handleDelete()}
          >
            Delete project
          </button>
        </div>
      </div>
    );
  }

  return (
    <div
      className="vs-proj-row-wrap"
      data-project-slug={project.slug}
      data-agent-id={`project:${project.slug}`}
    >
      <div className={`vs-proj-row${isActive ? ' is-active' : ''}`}>
        <button
          type="button"
          className="vs-proj-row-main"
          aria-current={isActive ? 'true' : undefined}
          onClick={() => onSelect(project.slug)}
        >
          {showCheckSlot && (
            <span className="vs-proj-check-slot" aria-hidden="true">
              {isActive ? <IconCheck size={14} stroke={1.75} /> : null}
            </span>
          )}
          <span className="vs-proj-row-content">
            <span className="vs-proj-row-top">
              <span className="vs-proj-row-title-wrap">
                <span className="vs-proj-row-title" title={project.title}>
                  {project.title}
                </span>
                {attention && !isActive && (
                  <span
                    className={`vs-proj-attention-dot${attention === 'failed' ? ' is-failed' : ''}`}
                    aria-label={attention === 'failed' ? 'Needs attention: failed' : 'New reply'}
                  />
                )}
              </span>

              {priorityActivity && (
                <span className="vs-proj-activity">
                  <span
                    className={`vs-proj-activity-dot${
                      priorityActivity.kind === 'failed' ? ' is-failed' : ''
                    }`}
                    aria-hidden="true"
                  />
                  <span>{priorityActivity.label}</span>
                </span>
              )}
            </span>

            <span className="vs-proj-row-meta">
              <span className="vs-proj-mono">{project.aspectRatio}</span>
              <span>·</span>
              <span className="vs-proj-mono">{formatProjectDuration(project.durationSec)}</span>
              {updatedAgo && (
                <>
                  <span>·</span>
                  <span>{updatedAgo}</span>
                </>
              )}
            </span>
          </span>
        </button>

        <button
          ref={setMenuAnchor}
          type="button"
          className="vs-proj-menu-btn"
          aria-label={`Project options for ${project.title}`}
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          onClick={(e) => {
            e.stopPropagation();
            onToggleMenu(project.slug);
          }}
        >
          <IconDots size={14} stroke={1.75} />
        </button>
      </div>

      {menuOpen && (
        <AnchoredRowMenu
          anchor={menuAnchor}
          label={`Actions for ${project.title}`}
          className="vs-proj-row-menu"
          onClose={() => onToggleMenu(project.slug)}
        >
          {project.dir && canRevealInFolder() && (
            <button
              type="button"
              role="menuitem"
              className="vs-proj-menu-item"
              onClick={() => { void revealPathViaHost(project.dir!); onToggleMenu(project.slug); }}
            >
              <IconFolderOpen size={14} stroke={1.75} />
              <span>Show in folder</span>
            </button>
          )}
          {project.dir && (
            <button
              type="button"
              role="menuitem"
              className="vs-proj-menu-item"
              title={project.dir}
              onClick={() => { void navigator.clipboard?.writeText(project.dir!).catch(() => {}); onToggleMenu(project.slug); }}
            >
              <IconCopy size={14} stroke={1.75} />
              <span>Copy path</span>
            </button>
          )}
          <button
            type="button"
            role="menuitem"
            className="vs-proj-menu-item"
            onClick={() => onStartRename(project.slug)}
          >
            <IconPencil size={14} stroke={1.75} />
            <span>Rename</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="vs-proj-menu-item"
            onClick={() => void onDuplicate(project.slug)}
          >
            <IconCopy size={14} stroke={1.75} />
            <span>Duplicate</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="vs-proj-menu-item is-danger"
            onClick={() => onStartDelete(project.slug)}
          >
            <IconTrash size={14} stroke={1.75} />
            <span>Delete project</span>
          </button>
        </AnchoredRowMenu>
      )}
    </div>
  );
};

// ============================================================================
// ProjectSwitcher Component (Trigger + 360px Ctrl+P Popover)
// ============================================================================

export const ProjectSwitcher: React.FC<ProjectSwitcherProps> = ({
  projects,
  activeSlug,
  attentionBySlug,
  onSelectProject,
  onNewProject,
  onRenameProject,
  onDuplicateProject,
  onDeleteProject,
  onClearAttention,
  enableShortcut = true,
  className,
}) => {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const [openMenuSlug, setOpenMenuSlug] = useState<string | null>(null);
  const [renamingSlug, setRenamingSlug] = useState<string | null>(null);
  const [confirmDeleteSlug, setConfirmDeleteSlug] = useState<string | null>(null);
  const [seenAttentionSnapshot, setSeenAttentionSnapshot] = useState<string>('');

  const containerRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  const activeProject = useMemo(
    () => projects.find((p) => p.slug === activeSlug) ?? null,
    [projects, activeSlug],
  );

  // Serialize current background attention map so opening clears the dot until new attention arrives
  const attentionSignature = useMemo(() => {
    const entries = Object.entries(attentionBySlug)
      .filter(([slug, val]) => slug !== activeSlug && val !== null)
      .sort(([a], [b]) => a.localeCompare(b));
    return JSON.stringify(entries);
  }, [attentionBySlug, activeSlug]);

  const rawBackgroundAttention = useMemo(
    () => getBackgroundAttentionKind(projects, activeSlug, attentionBySlug),
    [projects, activeSlug, attentionBySlug],
  );

  const visibleBackgroundAttention: ProjectAttention =
    rawBackgroundAttention && attentionSignature !== seenAttentionSnapshot
      ? rawBackgroundAttention
      : null;

  const openPopover = useCallback(() => {
    setOpen(true);
    setSearch('');
    setOpenMenuSlug(null);
    setRenamingSlug(null);
    setConfirmDeleteSlug(null);

    // Clear background attention dot on open
    setSeenAttentionSnapshot(attentionSignature);
    if (onClearAttention) {
      const slugsWithAttention = Object.entries(attentionBySlug)
        .filter(([slug, val]) => slug !== activeSlug && val !== null)
        .map(([slug]) => slug);
      if (slugsWithAttention.length > 0) {
        onClearAttention(slugsWithAttention);
      }
    }
  }, [activeSlug, attentionBySlug, attentionSignature, onClearAttention]);

  const closePopover = useCallback(() => {
    setOpen(false);
    setOpenMenuSlug(null);
    setRenamingSlug(null);
    setConfirmDeleteSlug(null);
  }, []);

  // Auto-focus search when popover opens
  useEffect(() => {
    if (!open) return;
    const raf = window.requestAnimationFrame(() => {
      searchInputRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(raf);
  }, [open]);

  // Ctrl+P / Cmd+P toggles switcher; Esc closes
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (enableShortcut && (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'p') {
        e.preventDefault();
        if (open) {
          closePopover();
        } else {
          openPopover();
        }
        return;
      }
      if (open && e.key === 'Escape') {
        e.preventDefault();
        if (renamingSlug || confirmDeleteSlug || openMenuSlug) {
          setRenamingSlug(null);
          setConfirmDeleteSlug(null);
          setOpenMenuSlug(null);
        } else {
          closePopover();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [enableShortcut, open, openPopover, closePopover, renamingSlug, confirmDeleteSlug, openMenuSlug]);

  // Close on outside click
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Element | null;
      // A row's menu is portaled out of the popover; a click in it is still inside the switcher.
      if (target?.closest?.(`[${ANCHORED_MENU_ATTR}]`)) return;
      if (containerRef.current && !containerRef.current.contains(target as Node)) {
        closePopover();
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    return () => document.removeEventListener('mousedown', onPointerDown);
  }, [open, closePopover]);

  const filteredProjects = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return projects;
    return projects.filter(
      (p) => p.title.toLowerCase().includes(q) || p.slug.toLowerCase().includes(q),
    );
  }, [projects, search]);

  return (
    <div
      ref={containerRef}
      data-testid="project-switcher"
      data-agent-id="project-switcher"
      className={className ? `vs-proj-switcher ${className}` : 'vs-proj-switcher'}
    >
      <button
        type="button"
        className="vs-proj-trigger"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label="Switch project"
        data-testid="project-switcher-trigger"
        onClick={() => (open ? closePopover() : openPopover())}
      >
        <IconFolder size={14} stroke={1.75} className="vs-proj-trigger-icon" aria-hidden="true" />
        {activeProject && <span className="vs-proj-trigger-caption">Project</span>}
        <span className="vs-proj-trigger-title">
          {activeProject ? activeProject.title : 'Projects'}
        </span>
        {visibleBackgroundAttention && (
          <span
            data-testid="project-switcher-attention-dot"
            className={`vs-proj-attention-dot${
              visibleBackgroundAttention === 'failed' ? ' is-failed' : ''
            }`}
            aria-label={
              visibleBackgroundAttention === 'failed'
                ? 'Background project failed'
                : 'Background project reply'
            }
          />
        )}
        <span className="vs-proj-trigger-chevron" aria-hidden="true">
          <IconChevronDown size={14} stroke={1.75} />
        </span>
      </button>

      {open && (
        <div
          role="dialog"
          aria-label="Projects"
          data-testid="project-switcher-popover"
          data-agent-id="project-switcher-popover"
          className="vs-proj-popover"
        >
          <div className="vs-proj-search-wrap">
            <span className="vs-proj-search-icon" aria-hidden="true">
              <IconSearch size={14} stroke={1.75} />
            </span>
            <input
              ref={searchInputRef}
              type="text"
              aria-label="Search projects"
              placeholder="Search projects..."
              className="vs-proj-search-input"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>

          <div className="vs-proj-list">
            {filteredProjects.length === 0 ? (
              <div className="vs-proj-empty-list">No matching projects.</div>
            ) : (
              filteredProjects.map((project) => (
                <ProjectRow
                  key={project.slug}
                  project={project}
                  isActive={project.slug === activeSlug}
                  attention={attentionBySlug[project.slug] ?? null}
                  menuOpen={openMenuSlug === project.slug}
                  renaming={renamingSlug === project.slug}
                  confirmingDelete={confirmDeleteSlug === project.slug}
                  showCheckSlot
                  onSelect={(slug) => {
                    onSelectProject(slug);
                    closePopover();
                  }}
                  onToggleMenu={(slug) => {
                    setConfirmDeleteSlug(null);
                    setRenamingSlug(null);
                    setOpenMenuSlug((prev) => (prev === slug ? null : slug));
                  }}
                  onStartRename={(slug) => {
                    setOpenMenuSlug(null);
                    setConfirmDeleteSlug(null);
                    setRenamingSlug(slug);
                  }}
                  onCommitRename={async (slug, newTitle) => {
                    await onRenameProject(slug, newTitle);
                    setRenamingSlug(null);
                  }}
                  onCancelInline={() => {
                    setRenamingSlug(null);
                    setConfirmDeleteSlug(null);
                  }}
                  onDuplicate={async (slug) => {
                    setOpenMenuSlug(null);
                    await onDuplicateProject(slug);
                  }}
                  onStartDelete={(slug) => {
                    setOpenMenuSlug(null);
                    setRenamingSlug(null);
                    setConfirmDeleteSlug(slug);
                  }}
                  onConfirmDelete={async (slug) => {
                    await onDeleteProject(slug);
                    setConfirmDeleteSlug(null);
                  }}
                />
              ))
            )}
          </div>

          <div className="vs-proj-footer">
            <button
              type="button"
              className="vs-proj-new-row"
              data-testid="project-switcher-new"
              onClick={() => {
                closePopover();
                onNewProject();
              }}
            >
              <IconPlus size={14} stroke={1.75} />
              <span>New project</span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
};

// ============================================================================
// EmptyProjectsPage Component (Full Page when No Project Is Open)
// ============================================================================

export const EmptyProjectsPage: React.FC<EmptyProjectsPageProps> = ({
  projects,
  attentionBySlug = {},
  onSelectProject,
  onNewProject,
  onRenameProject,
  onDuplicateProject,
  onDeleteProject,
  className,
}) => {
  const [openMenuSlug, setOpenMenuSlug] = useState<string | null>(null);
  const [renamingSlug, setRenamingSlug] = useState<string | null>(null);
  const [confirmDeleteSlug, setConfirmDeleteSlug] = useState<string | null>(null);

  return (
    <main
      aria-label="Projects"
      data-testid="empty-projects-page"
      className={className ? `vs-empty-projects ${className}` : 'vs-empty-projects'}
    >
      <div className="vs-empty-projects-inner">
        <header className="vs-empty-projects-header">
          <h1 className="vs-empty-projects-title">Projects</h1>
          <button type="button" className="vs-btn" onClick={onNewProject}>
            <IconPlus size={14} stroke={1.75} />
            <span>New project</span>
          </button>
        </header>

        {projects.length === 0 ? (
          <div className="vs-empty-projects-zero">
            <span>No projects yet.</span>
            <button type="button" className="vs-btn" onClick={onNewProject}>
              <IconPlus size={14} stroke={1.75} />
              <span>New project</span>
            </button>
          </div>
        ) : (
          <div className="vs-empty-projects-card">
            {projects.map((project) => (
              <ProjectRow
                key={project.slug}
                project={project}
                isActive={false}
                attention={attentionBySlug[project.slug] ?? null}
                menuOpen={openMenuSlug === project.slug}
                renaming={renamingSlug === project.slug}
                confirmingDelete={confirmDeleteSlug === project.slug}
                showCheckSlot={false}
                onSelect={onSelectProject}
                onToggleMenu={(slug) => {
                  setConfirmDeleteSlug(null);
                  setRenamingSlug(null);
                  setOpenMenuSlug((prev) => (prev === slug ? null : slug));
                }}
                onStartRename={(slug) => {
                  setOpenMenuSlug(null);
                  setConfirmDeleteSlug(null);
                  setRenamingSlug(slug);
                }}
                onCommitRename={async (slug, newTitle) => {
                  await onRenameProject(slug, newTitle);
                  setRenamingSlug(null);
                }}
                onCancelInline={() => {
                  setRenamingSlug(null);
                  setConfirmDeleteSlug(null);
                }}
                onDuplicate={async (slug) => {
                  setOpenMenuSlug(null);
                  await onDuplicateProject(slug);
                }}
                onStartDelete={(slug) => {
                  setOpenMenuSlug(null);
                  setRenamingSlug(null);
                  setConfirmDeleteSlug(slug);
                }}
                onConfirmDelete={async (slug) => {
                  await onDeleteProject(slug);
                  setConfirmDeleteSlug(null);
                }}
              />
            ))}
          </div>
        )}
      </div>
    </main>
  );
};

export default ProjectSwitcher;
