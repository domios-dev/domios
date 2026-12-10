import { useEffect, useId, useState } from 'react';
import type { ProjectsFolderState } from './settings-model';

/** The folder the studio keeps projects in. A typed path applies on Enter or when the field loses focus. */
export function ProjectsFolderField({
  value,
  folder,
  onCommit,
}: {
  value: string;
  folder: ProjectsFolderState | null;
  onCommit: (root: string) => void;
}) {
  const id = useId();
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);
  const pinned = folder?.pinned === true;

  const commit = () => {
    const next = draft.trim() || './projects';
    if (next === value) setDraft(value);
    else onCommit(next);
  };

  return (
    <div className="vs-settings-field vs-settings-field-full" data-testid="settings-projects-folder">
      <label className="vs-settings-label" htmlFor={id}>
        Projects folder
      </label>
      <input
        id={id}
        type="text"
        className="vs-input vs-mono"
        value={pinned && folder ? folder.path : draft}
        disabled={pinned}
        spellCheck={false}
        placeholder="./projects"
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') e.currentTarget.blur();
          if (e.key === 'Escape') {
            // Escape undoes the typing; it must not also close Settings.
            e.stopPropagation();
            setDraft(value);
          }
        }}
      />
      <span className="vs-settings-muted">
        {pinned
          ? 'This folder was set when the studio started, so it can’t be changed here.'
          : 'A relative path starts in the studio’s data folder. Changing it doesn’t move existing projects; the project list shows what’s in the new folder.'}
      </span>
      {folder && !pinned && (
        <span className="vs-settings-muted">
          In use: <span className="vs-settings-mono">{folder.path}</span>
        </span>
      )}
    </div>
  );
}
