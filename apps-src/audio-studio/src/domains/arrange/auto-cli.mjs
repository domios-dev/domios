import { isInsertAutoParam } from '../../shared/plugin-param.mjs';
// Plain ESM CLI module for A20 automation (`aus auto set|clear|ls`).

const AUTO_PARAMS = ['filter.cutoff', 'filter.res', 'drive.amount', 'gain', 'pan', 'pitch', 'master.gain', 'master.pump.depth', 'master.punch.attack', 'master.glue.threshold', 'master.mb.low.threshold', 'master.width'];
const AUTO_CURVES = ['lin', 'exp', 'step'];

function strFlag(flags, key) {
  const v = flags?.[key];
  if (typeof v === 'string') return v;
  if (Array.isArray(v) && v.length > 0) return String(v[v.length - 1]);
  return undefined;
}

function boolFlag(flags, key) {
  const v = flags?.[key];
  if (v === true || v === 'true' || v === '1') return true;
  if (v === false || v === 'false' || v === '0') return false;
  return undefined;
}

function formatDecimal(n, maxDecimals = 4) {
  const cleaned = Math.abs(n) < 1e-9 ? 0 : Math.round(n * 1e6) / 1e6;
  if (Math.abs(cleaned - Math.round(cleaned)) < 1e-9) return String(Math.round(cleaned));
  return Number(cleaned.toFixed(maxDecimals)).toString();
}

function formatBarBeat(beats, sig = [4, 4]) {
  const bpb = sig[0] || 4;
  const safe = Math.abs(beats) < 1e-9 ? 0 : Math.round(beats * 1e6) / 1e6;
  const barIdx = Math.floor((safe + 1e-9) / bpb);
  const beat = Math.round((safe - barIdx * bpb + 1) * 1e6) / 1e6;
  return `${barIdx + 1}:${formatDecimal(beat)}`;
}

function formatAutoValue(param, val) {
  if (param === 'filter.cutoff') return `${formatDecimal(val, 2)}Hz`;
  if (param === 'gain' || param === 'master.gain') {
    const c = Math.abs(val) < 1e-9 ? 0 : Math.round(val * 1e6) / 1e6;
    return `${c > 0 ? `+${formatDecimal(c, 2)}` : formatDecimal(c, 2)}dB`;
  }
  return formatDecimal(val, 3);
}

function formatAutoLine(curve, sig = [4, 4]) {
  const pts = (curve.points ?? []).map((pt, idx) => {
    const pos = formatBarBeat(pt.beat, sig);
    const val = formatAutoValue(curve.param, pt.value);
    return idx === 0 ? `${pos}=${val}` : `${pos}=${val}:${pt.curve === 'expression' ? `expression(${encodeURIComponent(pt.expression ?? '')})` : pt.curve ?? 'lin'}`;
  });
  return `auto ${curve.target} ${curve.param} ${pts.join(' ')}`;
}

function parsePointToken(raw, param, sig, api) {
  const s = String(raw).trim();
  const eqIdx = s.indexOf('=');
  if (eqIdx <= 0 || eqIdx === s.length - 1) {
    api.fail(`Invalid breakpoint "${raw}"; expected <bar>:<beat>=<val>[:<lin|exp|step>].`, 2);
  }
  const posPart = s.slice(0, eqIdx);
  const rhs = s.slice(eqIdx + 1);

  const bpb = sig[0] || 4;
  const posBody = posPart.startsWith('@') ? posPart.slice(1) : posPart;
  const pm = /^(\d+):(\d+(?:\.\d+)?)$/.exec(posBody);
  let beat;
  if (pm) {
    const bar = Number(pm[1]);
    const b = Number(pm[2]);
    if (bar < 1 || b < 1 || b >= bpb + 1) {
      api.fail(`Position "${posPart}" is out of range for ${sig[0]}/${sig[1]}.`, 2);
    }
    beat = (bar - 1) * bpb + (b - 1);
  } else {
    const num = Number(posBody);
    if (!Number.isFinite(num) || num < 0) {
      api.fail(`Invalid position "${posPart}"; expected <bar>:<beat>.`, 2);
    }
    beat = num;
  }

  let valPart = rhs;
  let curve;
  const colonIdx = rhs.lastIndexOf(':');
  if (colonIdx !== -1) {
    valPart = rhs.slice(0, colonIdx);
    const curveRaw = rhs.slice(colonIdx + 1).toLowerCase();
    if (!AUTO_CURVES.includes(curveRaw)) {
      api.fail(`Invalid curve "${rhs.slice(colonIdx + 1)}"; expected lin, exp, or step.`, 2);
    }
    curve = curveRaw;
  }

  let value;
  if (param === 'filter.cutoff') {
    const hm = /^([+-]?\d+(?:\.\d+)?)(kHz|Hz)?$/i.exec(valPart.trim());
    if (!hm) api.fail(`Invalid cutoff value "${valPart}"; expected Hz or kHz.`, 2);
    value = Number(hm[1]) * (hm[2] && hm[2].toLowerCase() === 'khz' ? 1000 : 1);
  } else if (param === 'gain' || param === 'master.gain') {
    const stripped = valPart.trim().replace(/dB$/i, '');
    value = Number(stripped);
  } else {
    value = Number(valPart.trim());
  }
  if (!Number.isFinite(value)) {
    api.fail(`Invalid value "${valPart}" for ${param}.`, 2);
  }

  return curve !== undefined ? { beat, value, curve } : { beat, value };
}

export const autoNoun = {
  summary: 'Manage per-lane and master parameter automation curves',
  verbs: {
    ls: {
      summary: 'List automation curves',
      usage: 'aus auto ls [--lane <laneId|master>] [--json]',
      examples: ['aus auto ls', 'aus auto ls --lane lane2'],
      async run(args, api) {
        const slug = api.requireProject();
        const doc = await api.get(`projects/${encodeURIComponent(slug)}`);
        const sig = doc.tempo?.sig ?? [4, 4];
        const filterTarget = strFlag(args.flags, 'lane') ?? strFlag(args.flags, 'target');
        const all = Array.isArray(doc.automation) ? doc.automation : [];
        const items = filterTarget ? all.filter((a) => a.target === filterTarget) : all;
        const human = () => {
          if (!items.length) return 'No automation.';
          return items.map((a) => formatAutoLine(a, sig)).join('\n');
        };
        api.print(items, human);
      },
    },

    set: {
      summary: 'Set a breakpoint automation curve for a lane parameter or master.gain',
      usage:
        'aus auto set <laneId|master> <param> <bar:beat=val[:lin|exp|step]> [...] [--expression <text>] [--dry-run] [--json]',
      examples: [
        'aus auto set lane2 filter.cutoff 1:1=180Hz 9:1=6000Hz:exp 13:1=400Hz:lin',
        'aus auto set lane2 drive.amount 1:1=0.1 9:1=0.8:exp',
        "aus auto set lane2 pan 1:1=0 9:1=0 --expression '0.5*sin(beat)'",
        'aus auto set master master.gain 1:1=0dB 9:1=-6dB:lin',
      ],
      async run(args, api) {
        const slug = api.requireProject();
        const pos = args._ ?? [];
        if (pos.length < 2) {
          api.fail(
            'Usage: aus auto set <laneId|master> <param> <bar:beat=val[:lin|exp|step]> [...]',
            2,
          );
        }

        let target;
        let param;
        let pointTokens;
        if (pos[0] === 'master.gain') {
          target = 'master';
          param = 'master.gain';
          pointTokens = pos.slice(1);
        } else {
          if (pos.length < 3) {
            api.fail(
              'Usage: aus auto set <laneId|master> <param> <bar:beat=val[:lin|exp|step]> [...]',
              2,
            );
          }
          target = pos[0];
          param = target === 'master' && pos[1] === 'gain' ? 'master.gain' : pos[1];
          pointTokens = pos.slice(2);
        }

        if (!AUTO_PARAMS.includes(param) && !isInsertAutoParam(param)) {
          api.fail(
            `Unknown automation parameter "${param}"; expected ${AUTO_PARAMS.join(', ')}.`,
            2,
          );
        }
        if (pointTokens.length === 0) {
          api.fail('At least one breakpoint (<bar>:<beat>=<val>[:<curve>]) is required.', 2);
        }

        const doc = await api.get(`projects/${encodeURIComponent(slug)}`);
        const sig = doc.tempo?.sig ?? [4, 4];
        const points = pointTokens.map((tok) => parsePointToken(tok, param, sig, api));
        const expression = strFlag(args.flags, 'expression');
        if (args.flags.expression !== undefined && expression === undefined) api.fail('--expression requires expression text.', 2);
        if (expression !== undefined) {
          if (points.length < 2) api.fail('An expression segment needs at least two breakpoints.', 2);
          points[points.length - 1].curve = 'expression';
          points[points.length - 1].expression = expression;
        }

        const res = await api.ops(
          [{ op: 'auto.set', target, param, points }],
          { dryRun: Boolean(boolFlag(args.flags, 'dry-run')) },
        );
        api.print(
          res,
          () => `${res.dryRun ? 'dry-run: ' : ''}set automation ${target} ${param} (${points.length} pts) at rev ${res.revision}`,
        );
      },
    },

    clear: {
      summary: 'Clear one or all automation curves on a lane or master',
      usage: 'aus auto clear <laneId|master> [<param>] [--dry-run] [--json]',
      examples: [
        'aus auto clear lane2 filter.cutoff',
        'aus auto clear lane2',
        'aus auto clear master master.gain',
      ],
      async run(args, api) {
        api.requireProject();
        const pos = args._ ?? [];
        if (pos.length < 1) {
          api.fail('Usage: aus auto clear <laneId|master> [<param>]', 2);
        }

        let target;
        let param;
        if (pos[0] === 'master.gain') {
          target = 'master';
          param = 'master.gain';
        } else {
          target = pos[0];
          if (pos[1] !== undefined) {
            param = target === 'master' && pos[1] === 'gain' ? 'master.gain' : pos[1];
            if (!AUTO_PARAMS.includes(param) && !isInsertAutoParam(param)) {
              api.fail(
                `Unknown automation parameter "${param}"; expected ${AUTO_PARAMS.join(', ')}.`,
                2,
              );
            }
          }
        }

        const op = param ? { op: 'auto.clear', target, param } : { op: 'auto.clear', target };
        const res = await api.ops([op], { dryRun: Boolean(boolFlag(args.flags, 'dry-run')) });
        api.print(
          res,
          () => `${res.dryRun ? 'dry-run: ' : ''}cleared automation ${target}${param ? ` ${param}` : ''} at rev ${res.revision}`,
        );
      },
    },
  },
};
