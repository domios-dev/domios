
import { IconArrowBackUp, IconMessagePlus } from '@tabler/icons-react';


import '../features/generation/generation.css';


export interface InspectorPanelProps {
  onClose?: () => void;
}

import { formatRelativeTime, formatChangeEntryPlainEnglish } from './inspector-format';


import { useInspectorPanel } from './useInspectorPanel';


export function renderInspectorChanges(scope: ReturnType<typeof useInspectorPanel>) {
  const { tab, changeLog, followChanges, setFollowChanges, activeProject, handleJumpToChangeClip, undoOwnerOp, askToRevertAgentOp } = scope;
  return (
    tab === 'changes' && (
          <div
            data-testid="changes-panel"
            data-agent-id="changes"
            className="flex flex-col gap-2.5 text-[12px]"
          >
            <div
              className="flex items-center justify-between gap-2 pb-2"
              style={{ borderBottom: '1px solid var(--vs-border-subtle)' }}
            >
              <span className="vs-muted text-[11px]">
                {changeLog.length === 0
                  ? 'No revisions yet'
                  : `${changeLog.length} ${changeLog.length === 1 ? 'change' : 'changes'}`}
              </span>
              <label className="flex cursor-pointer items-center gap-1.5 text-[11px] select-none">
                <input
                  type="checkbox"
                  data-testid="changes-follow-toggle"
                  checked={followChanges}
                  onChange={(e) => setFollowChanges(e.target.checked)}
                />
                <span className="vs-muted">Follow changes</span>
              </label>
            </div>

            {changeLog.length === 0 ? (
              <div className="vs-muted p-5 text-center text-[12px]">
                No changes recorded yet.
              </div>
            ) : (
              <div className="flex flex-col gap-2">
                {changeLog.map((entry) => {
                  const isOwner = entry.actor.kind === 'owner';
                  const rawActorName = (entry.actor.name || '').trim();
                  const actorLabel = isOwner
                    ? 'You'
                    : rawActorName &&
                        !/^(agent|user|owner)$/i.test(rawActorName)
                      ? rawActorName
                      : 'Editor';
                  const isUndoRecord = entry.summary.startsWith('undo ');
                  const canUndo =
                    isOwner &&
                    !entry.undoneAt &&
                    !isUndoRecord &&
                    Array.isArray(entry.inverseOps) &&
                    entry.inverseOps.length > 0;
                  const targetClip =
                    entry.changedClipIds.length > 0
                      ? activeProject?.timeline.clips.find((c) =>
                          entry.changedClipIds.includes(c.id),
                        ) ?? null
                      : null;

                  const plainSummary = formatChangeEntryPlainEnglish(
                    entry,
                    activeProject,
                    actorLabel,
                  );

                  return (
                    <div
                      key={entry.id}
                      data-testid={`change-row-${entry.id}`}
                      data-agent-id={`change:${entry.id}`}
                      data-actor-kind={entry.actor.kind}
                      className="vs-change-row"
                    >
                      <div className="vs-change-row-head">
                        <span className="vs-change-row-actor">
                          <span
                            className="vs-status-dot vs-status-dot-muted"
                            aria-hidden="true"
                          />
                          <span className="truncate">{actorLabel}</span>
                          <span className="vs-mono vs-muted text-[11px]">
                            rev {entry.revision}
                          </span>
                        </span>
                        <span className="vs-muted shrink-0 text-[11px]">
                          {formatRelativeTime(entry.at)}
                        </span>
                      </div>

                      <div className="vs-change-row-summary">{plainSummary}</div>

                      <div className="vs-change-row-foot">
                        {targetClip ? (
                          <button
                            type="button"
                            className="vs-btn vs-btn-ghost min-w-0 justify-start px-1.5 text-left text-[11px]"
                            style={{ height: '22px', maxWidth: '150px', justifyContent: 'flex-start' }}
                            title={targetClip.name}
                            onClick={() => handleJumpToChangeClip(entry)}
                          >
                            <span className="truncate">{targetClip.name}</span>
                          </button>
                        ) : (
                          <span className="vs-muted vs-mono text-[11px]">
                            {entry.changedClipIds[0] ?? ''}
                          </span>
                        )}

                        {entry.undoneAt ? (
                          <span className="vs-muted text-[11px]">Undone</span>
                        ) : canUndo ? (
                          <button
                            type="button"
                            data-testid={`change-undo-${entry.id}`}
                            className="vs-btn vs-btn-ghost"
                            style={{ height: '24px', padding: '0 8px', fontSize: '11px' }}
                            onClick={() => void undoOwnerOp(entry.id)}
                          >
                            <IconArrowBackUp size={13} stroke={1.75} />
                            <span>Undo</span>
                          </button>
                        ) : !isOwner ? (
                          <button
                            type="button"
                            data-testid={`change-ask-revert-${entry.id}`}
                            className="vs-btn vs-btn-ghost"
                            style={{ height: '24px', padding: '0 8px', fontSize: '11px' }}
                            onClick={() => askToRevertAgentOp(entry)}
                          >
                            <IconMessagePlus size={13} stroke={1.75} />
                            <span>Ask to revert</span>
                          </button>
                        ) : null}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )
  );
}
