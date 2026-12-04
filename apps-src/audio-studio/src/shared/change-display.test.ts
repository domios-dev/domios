import { expect, it } from 'vitest';
import { formatActorName, formatRelativeTime } from './change-display.mjs';

it('formats people and relative times consistently', () => {
  expect(formatActorName({ kind: 'owner' })).toBe('You');
  expect(formatActorName({ kind: 'agent', label: 'Composer' })).toBe('Composer');
  expect(formatActorName({ kind: 'system', label: 'analysis' })).toBe('Composer');
  const now = Date.parse('2026-01-01T12:00:00Z');
  expect(formatRelativeTime('2026-01-01T11:59:50Z', now)).toBe('Just now');
  expect(formatRelativeTime('2026-01-01T10:00:00Z', now)).toBe('2h ago');
});
