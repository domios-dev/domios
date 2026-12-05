import type { RefObject } from "react";
import { AnchoredPopover } from "../shared/AnchoredPopover";

export interface WorkspaceAppSavePopoverProps {
  open: boolean;
  anchor: RefObject<HTMLElement | null>;
  title: string;
  slug: string;
  busy: boolean;
  onTitleChange: (value: string) => void;
  onSlugChange: (value: string) => void;
  onSubmit: () => void;
  onClose: () => void;
}

export function WorkspaceAppSavePopover({
  open,
  anchor,
  title,
  slug,
  busy,
  onTitleChange,
  onSlugChange,
  onSubmit,
  onClose,
}: WorkspaceAppSavePopoverProps) {
  return (
    <AnchoredPopover open={open} anchor={anchor} placement="bottom-end" gap={6} onClose={onClose}>
      <form
        className="workspace-app-popover"
        aria-label="Save app to workspace"
        onSubmit={(event) => {
          event.preventDefault();
          onSubmit();
        }}
      >
        <input
          type="text"
          className="workspace-app-input"
          aria-label="Save app title"
          value={title}
          onChange={(event) => onTitleChange(event.target.value)}
        />
        <input
          type="text"
          className="workspace-app-input"
          aria-label="Save app slug"
          value={slug}
          onChange={(event) => onSlugChange(event.target.value)}
        />
        <div className="workspace-app-card-actions">
          <button type="submit" className="workspace-app-btn is-primary" disabled={busy}>
            Save
          </button>
          <button type="button" className="workspace-app-btn" onClick={onClose}>
            Cancel
          </button>
        </div>
      </form>
    </AnchoredPopover>
  );
}

export interface WorkspaceAppHandlesPopoverProps {
  appId: string;
  open: boolean;
  anchor: RefObject<HTMLElement | null>;
  value: string;
  busy: boolean;
  onChange: (value: string) => void;
  onSubmit: () => void;
  onClose: () => void;
}

export function WorkspaceAppHandlesPopover({
  appId,
  open,
  anchor,
  value,
  busy,
  onChange,
  onSubmit,
  onClose,
}: WorkspaceAppHandlesPopoverProps) {
  return (
    <AnchoredPopover open={open} anchor={anchor} placement="bottom-end" gap={6} onClose={onClose}>
      <form
        className="workspace-app-popover"
        aria-label="Edit app open handles"
        onSubmit={(event) => {
          event.preventDefault();
          onSubmit();
        }}
      >
        <label className="workspace-app-popover-label" htmlFor={`handles-${appId}`}>
          Open handles (comma-separated)
        </label>
        <input
          id={`handles-${appId}`}
          type="text"
          className="workspace-app-input"
          aria-label="Open handles"
          placeholder="e.g. alert, checkin"
          value={value}
          onChange={(event) => onChange(event.target.value)}
        />
        <div className="workspace-app-card-actions">
          <button type="submit" className="workspace-app-btn is-primary" disabled={busy}>
            Apply
          </button>
          <button type="button" className="workspace-app-btn" onClick={onClose}>
            Cancel
          </button>
        </div>
      </form>
    </AnchoredPopover>
  );
}
