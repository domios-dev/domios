import React, { useMemo, useState } from 'react';
import { IconExternalLink, IconLayoutColumns, IconPhoto, IconRoute } from '@tabler/icons-react';
import type { ProjectState } from '../../shared/schema';
import {
  createEmbedActionGuard,
  openEmbedInApp,
  type ParsedEmbedRoute,
} from './embed-bridge';
import { selectReferencesForEmbed } from './embed-selectors';

export interface ReferencesEmbedViewProps {
  project: ProjectState;
  route: ParsedEmbedRoute;
}

export const ReferencesEmbedView: React.FC<ReferencesEmbedViewProps> = ({
  project,
  route,
}) => {
  const shotIdParam = typeof route.params.shotId === 'string' ? route.params.shotId.trim() : '';
  const filterRefs = useMemo(() => {
    const raw = route.params.refs;
    return Array.isArray(raw) ? raw.map((r) => String(r || '').trim()).filter(Boolean) : undefined;
  }, [route.params.refs]);

  const data = useMemo(
    () => selectReferencesForEmbed(project, shotIdParam, filterRefs),
    [project, shotIdParam, filterRefs],
  );

  const [selectedRefId, setSelectedRefId] = useState<string | null>(
    () => data.items[0]?.id ?? null,
  );
  const [compareSent, setCompareSent] = useState(false);

  const actionGuard = useMemo(
    () => createEmbedActionGuard(route.readOnly),
    [route.readOnly],
  );

  const selectedRef = data.items.find((i) => i.id === selectedRefId) ?? data.items[0] ?? null;
  const slug = project.metadata.slug;

  if (!data.clipId) {
    return (
      <div className="vs-embed-center" data-testid="embed-refs-missing">
        <span>Shot “{shotIdParam || 'unknown'}” was not found in this project.</span>
      </div>
    );
  }

  if (data.items.length === 0) {
    return (
      <div className="vs-embed-center" data-testid="embed-refs-empty">
        <span>No keyframes or references attached to {data.shotId} yet.</span>
      </div>
    );
  }

  return (
    <div
      className="vs-embed-body"
      data-testid="embed-view-references"
      data-agent-id="embed:references"
    >
      <div className="vs-embed-refs-grid" role="list" aria-label={`References for ${data.shotId}`}>
        {data.items.map((item) => {
          const isSelected = selectedRef?.id === item.id;
          return (
            <button
              key={item.id}
              type="button"
              role="listitem"
              data-testid={`embed-ref-card-${item.id}`}
              data-agent-id={item.id}
              aria-pressed={isSelected}
              aria-label={`${item.roleLabel}: ${item.caption}`}
              className={`vs-embed-ref-card${isSelected ? ' is-selected' : ''}`}
              onClick={() => setSelectedRefId(item.id)}
            >
              <div className="vs-embed-media">
                {item.thumbUrl ? (
                  <img
                    src={item.thumbUrl}
                    alt={`${data.shotId} ${item.roleLabel}`}
                    loading="lazy"
                    className="vs-embed-media-el"
                    style={item.isGrey ? { filter: 'grayscale(1)' } : undefined}
                  />
                ) : (
                  <div className="vs-embed-media-placeholder" aria-hidden="true">
                    {item.isCamera ? (
                      <IconRoute size={18} stroke={1.6} />
                    ) : (
                      <IconPhoto size={18} stroke={1.6} />
                    )}
                  </div>
                )}
              </div>
              <span className="vs-embed-ref-role" title={item.roleLabel}>
                {item.pinned ? `${item.roleLabel} · pinned` : item.roleLabel}
              </span>
              <span className="vs-embed-ref-caption" title={item.caption}>
                {item.caption}
              </span>
            </button>
          );
        })}
      </div>

      <div className="vs-embed-tl-footer">
        <span className="vs-embed-sub">
          {selectedRef
            ? `${selectedRef.roleLabel} · ${selectedRef.caption}`
            : `${data.items.length} references`}
        </span>

        {!route.readOnly && (
          <div className="vs-embed-header-actions">
            <button
              type="button"
              className="vs-embed-btn"
              data-testid="embed-refs-compare-btn"
              aria-label={`Compare references for ${data.shotId}`}
              onClick={async () => {
                const res = await actionGuard.send('compare_references', {
                  label: `Compare references for ${data.shotId}`,
                  project: slug,
                  shotId: data.shotId,
                  refId: selectedRef?.id ?? null,
                });
                if (res.ok) setCompareSent(true);
              }}
            >
              <IconLayoutColumns size={12} stroke={1.8} />
              <span>{compareSent ? 'Requested' : 'Compare'}</span>
            </button>
            <button
              type="button"
              className="vs-embed-btn"
              data-testid="embed-refs-open-btn"
              aria-label={`Open ${data.shotId} references in Video Studio`}
              onClick={() =>
                void openEmbedInApp({
                  readOnly: route.readOnly,
                  object: data.shotId,
                  project: slug,
                  view: 'references',
                  extra: { shotId: data.shotId, refId: selectedRef?.id ?? null },
                })
              }
            >
              <IconExternalLink size={12} stroke={1.8} />
              <span>Open</span>
            </button>
          </div>
        )}
      </div>
    </div>
  );
};

export default ReferencesEmbedView;
