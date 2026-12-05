/** Human-facing author name for both the app and CLI. */
export function formatActorName(actor) {
  const kind = typeof actor === 'string' ? actor : actor?.kind;
  if (String(kind ?? '').toLowerCase() === 'owner') return 'You';
  const label = typeof actor === 'string' ? actor.trim() : actor?.label?.trim();
  if (!label || /^(agent|system|analysis|analysis-fit|arrange-apply|(?:tab|task|agent)_[a-z0-9_-]+|[0-9a-f]{8}(?:-[0-9a-f-]+)?)$/i.test(label)) return 'Composer';
  return label;
}

export function formatRelativeTime(value, now = Date.now()) {
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) return '';
  const seconds = Math.max(0, Math.floor((now - timestamp) / 1000));
  if (seconds < 60) return 'Just now';
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  return `${Math.floor(seconds / 86400)}d ago`;
}
