import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { IconCheck, IconExternalLink, IconRefresh } from '@tabler/icons-react';
import type { ProjectState } from '../../shared/schema';
import {
  createEmbedActionGuard,
  openEmbedInApp,
  type ParsedEmbedRoute,
} from './embed-bridge';
import { formatEmbedTime, selectShotsForEmbed } from './embed-selectors';
import { PosterVideoPreview } from './PosterVideoPreview';

export interface ShotsEmbedViewProps {
  project: ProjectState;
  route: ParsedEmbedRoute;
}

export const ShotsEmbedView: React.FC<ShotsEmbedViewProps> = ({ project, route }) => {
  const requestedIds = useMemo(() => {
    const raw = route.params.ids;
    if (Array.isArray(raw)) {
      return raw.map((x) => String(x || '').trim()).filter(Boolean);
    }
    return [];
  }, [route.params.ids]);

  const cards = useMemo(
    () => selectShotsForEmbed(project, requestedIds),
    [project, requestedIds],
  );

  const actionGuard = useMemo(
    () => createEmbedActionGuard(route.readOnly),
    [route.readOnly],
  );

  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [sentByShot, setSentByShot] = useState<Record<string, string>>({});
  const stripRef = useRef<HTMLDivElement | null>(null);
  const [scrollFade, setScrollFade] = useState<{ left: boolean; right: boolean }>({
    left: false,
    right: false,
  });

  const updateScrollFade = useCallback(() => {
    const el = stripRef.current;
    if (!el) return;
    const left = el.scrollLeft > 4;
    const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 4;
    setScrollFade((prev) =>
      prev.left === left && prev.right === right ? prev : { left, right },
    );
  }, []);

  useEffect(() => {
    updateScrollFade();
    const el = stripRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => updateScrollFade());
    ro.observe(el);
    return () => ro.disconnect();
  }, [cards.length, updateScrollFade]);

  const slug = project.metadata.slug;

  const handleAction = async (
    kind: 'approve' | 'redo',
    shotId: string,
    clipId: string | null,
  ) => {
    if (route.readOnly || busyKey) return;
    const key = `${kind}:${shotId}`;
    setBusyKey(key);
    try {
      const label = kind === 'approve' ? `Approve ${shotId}` : `Redo ${shotId}`;
      const res = await actionGuard.send(kind, {
        label,
        project: slug,
        shotId,
        clipId,
      });
      if (res.ok) {
        setSentByShot((prev) => ({
          ...prev,
          [shotId]: kind === 'approve' ? 'Approved' : 'Redo sent',
        }));
      }
    } finally {
      setBusyKey(null);
    }
  };

  if (requestedIds.length === 0) {
    return (
      <div className="vs-embed-center" data-testid="embed-shots-empty">
        <span>No shot IDs were provided.</span>
      </div>
    );
  }

  return (
    <div
      className="vs-embed-body"
      data-testid="embed-view-shots"
      data-agent-id="embed:shots"
    >
      <div
        className={`vs-embed-shots-strip-wrap${scrollFade.left ? ' has-overflow-left' : ''}${scrollFade.right ? ' has-overflow-right' : ''}`}
      >
        <div
          ref={stripRef}
          className="vs-embed-shots-strip"
          role="list"
          aria-label="Shots"
          onScroll={updateScrollFade}
        >
        {cards.map((card) => {
          const sentNote = sentByShot[card.shotId];
          return (
            <article
              key={card.requestedId}
              role="listitem"
              className="vs-embed-shot-card"
              data-testid={`embed-shot-card-${card.shotId}`}
              data-agent-id={card.shotId}
            >
              <PosterVideoPreview
                posterUrl={card.posterUrl}
                videoUrl={card.videoUrl}
                alt={card.title}
                isGrey={card.isGrey}
              />

              <div className="vs-embed-shot-meta">
                <span className="vs-embed-shot-title" title={card.title}>
                  {card.title}
                </span>
                <span className="vs-status shrink-0" style={{ fontSize: '11px' }}>
                  <span
                    className={`vs-status-dot ${card.statusDotClass}`}
                    aria-hidden="true"
                  />
                  <span>{sentNote || card.statusLabel}</span>
                </span>
              </div>

              {!card.missing && (
                <div className="vs-embed-sub vs-mono">
                  {formatEmbedTime(card.startSec)}–{formatEmbedTime(card.endSec)}
                  {card.beatLabel ? ` · ${card.beatLabel}` : ''}
                </div>
              )}

              <p className="vs-embed-shot-caption" title={card.caption}>
                {card.caption}
              </p>

              <div className="vs-embed-shot-actions">
                {!route.readOnly ? (
                  <>
                    <button
                      type="button"
                      className="vs-embed-btn"
                      data-testid={`embed-shot-approve-${card.shotId}`}
                      aria-label={`Approve ${card.shotId}`}
                      disabled={card.missing || Boolean(busyKey)}
                      onClick={() => void handleAction('approve', card.shotId, card.clipId)}
                    >
                      <IconCheck size={12} stroke={1.8} />
                      <span>Approve</span>
                    </button>
                    <button
                      type="button"
                      className="vs-embed-btn"
                      data-testid={`embed-shot-redo-${card.shotId}`}
                      aria-label={`Redo ${card.shotId}`}
                      disabled={card.missing || Boolean(busyKey)}
                      onClick={() => void handleAction('redo', card.shotId, card.clipId)}
                    >
                      <IconRefresh size={12} stroke={1.8} />
                      <span>Redo</span>
                    </button>
                    <button
                      type="button"
                      className="vs-embed-btn vs-embed-btn-ghost"
                      data-testid={`embed-shot-open-${card.shotId}`}
                      aria-label={`Open ${card.shotId} in Video Studio`}
                      disabled={card.missing}
                      onClick={() =>
                        void openEmbedInApp({
                          readOnly: route.readOnly,
                          object: card.shotId,
                          project: slug,
                          view: 'shots',
                          extra: { shotId: card.shotId, clipId: card.clipId },
                        })
                      }
                    >
                      <IconExternalLink size={12} stroke={1.8} />
                      <span>Open</span>
                    </button>
                  </>
                ) : (
                  <span className="vs-embed-readonly-pill">Read-only</span>
                )}
              </div>
            </article>
          );
        })}
        </div>
      </div>
    </div>
  );
};

export default ShotsEmbedView;
