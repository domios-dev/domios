
export const OWNER_CUT_LOCK_MS = 10_000;
export const EPS = 0.002;
export const COMP_EPS = 1e-4;
export const DEFAULT_MAX_LINES = 60;
export const DEFAULT_MAX_CHARS = 8000;

export const VALID_LANE_KINDS = new Set([
  'video',
  'scenes',
  'audio',
  'overlay',
  'captions',
  'guide',
  'depth',
  'music', // accepted alias for audio
]);

export const VALID_LANE_FLAGS = new Set(['muted', 'hidden', 'locked', 'curves']);
export const VALID_TRANS_TYPES = new Set(['fade', 'xfade', 'crossfade', 'wipe', 'slide']);
export const VALID_TRANS_DIRS = new Set(['left', 'right', 'up', 'down']);
export const VALID_FX_KINDS = new Set(['blend', 'reveal', 'pip']);
export const VALID_PRESET_FX_KINDS = new Set(['reveal-diagonal', 'split-2up', 'split-3up', 'preset']);
export const COMPOSITING_OP_NAMES = new Set([
  'set_clip_transform',
  'add_clip_mask',
  'update_clip_mask',
  'remove_clip_mask',
  'set_clip_keyframe',
  'remove_clip_keyframe',
]);

export const READONLY_META_KEYS = new Set([
  'take.count',
  'take.list',
  'slot.grid',
  'gen.status',
  'gen.engine',
  'gen.recipe',
  'gen.node',
  'gen.gpu',
  'gen.progress',
  'gen.eta',
  'gen.queue_pos',
  'gen.source',
  'link.app',
  'link.project',
  'link.rev',
  'link.latest_rev',
  'overlay.id',
  'overlay.kind',
  'overlay.dir',
  'media',
  'source',
  'status',
]);

// ============================================================================
// Numeric / Time Formatting & Parsing Helpers
// ============================================================================

export function roundSec(val) {
  return Math.round(Number(val) * 1000) / 1000;
}

export function formatDur(sec) {
  const n = Math.max(0, roundSec(Number(sec) || 0));
  const oneDec = Number(n.toFixed(1));
  if (Math.abs(n - oneDec) <= 1e-4) {
    return `${oneDec.toFixed(1)}s`;
  }
  const trimmed = n.toFixed(3).replace(/0+$/, '').replace(/\.$/, '');
  return `${trimmed}s`;
}

export function formatGapNum(sec) {
  const n = Math.max(0, roundSec(Number(sec) || 0));
  const oneDec = Number(n.toFixed(1));
  if (Math.abs(n - oneDec) <= 1e-4) {
    return oneDec.toFixed(1);
  }
  return n.toFixed(3).replace(/0+$/, '').replace(/\.$/, '');
}

export function formatTimecode(sec) {
  const s = Math.max(0, roundSec(Number(sec) || 0));
  const totalWhole = Math.floor(s);
  const mins = Math.floor(totalWhole / 60);
  const remSec = s - mins * 60;
  const wholeRem = Math.floor(remSec);
  const frac = remSec - wholeRem;
  const secStr = String(wholeRem).padStart(2, '0');
  if (frac > 0.005) {
    const fracStr = frac.toFixed(2).slice(1).replace(/0+$/, '');
    return `${mins}:${secStr}${fracStr}`;
  }
  return `${mins}:${secStr}`;
}

export function parseDurationToken(raw, fps = 24) {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  const m = s.match(/^(\d+(?:\.\d+)?|\.\d+)(s|f)?$/);
  if (!m) return null;
  const num = Number(m[1]);
  if (!Number.isFinite(num) || num < 0) return null;
  if (m[2] === 'f') {
    return roundSec(num / (fps || 24));
  }
  return roundSec(num);
}

export function parseTimeVal(raw, fps = 24) {
  if (typeof raw === 'number' && Number.isFinite(raw)) return roundSec(raw);
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!s) return null;
  // M:SS(.ms) or H:MM:SS(.ms)
  const parts = s.split(':');
  if (parts.length === 2 || parts.length === 3) {
    const nums = parts.map((p) => Number(p));
    if (nums.some((n) => !Number.isFinite(n) || n < 0)) return null;
    if (parts.length === 2) {
      return roundSec(nums[0] * 60 + nums[1]);
    }
    return roundSec(nums[0] * 3600 + nums[1] * 60 + nums[2]);
  }
  return parseDurationToken(s, fps);
}

export function parseRangeSpec(raw, fps = 24) {
  if (!raw) return null;
  if (typeof raw === 'object' && raw !== null) {
    const startSec = Number(raw.startSec);
    const endSec = Number(raw.endSec);
    if (Number.isFinite(startSec) && Number.isFinite(endSec) && endSec >= startSec) {
      return { startSec: roundSec(startSec), endSec: roundSec(endSec) };
    }
    return null;
  }
  const str = String(raw).trim();
  const sep = str.includes('..') ? '..' : str.includes('-') ? '-' : null;
  if (!sep) return null;
  const idx = str.indexOf(sep);
  const left = str.slice(0, idx).trim();
  const right = str.slice(idx + sep.length).trim();
  const startSec = parseTimeVal(left, fps);
  const endSec = parseTimeVal(right, fps);
  if (startSec === null || endSec === null || endSec < startSec) return null;
  return { startSec, endSec };
}

// ============================================================================
// Lane Mapping & Stable Element ID Resolution
// ============================================================================
