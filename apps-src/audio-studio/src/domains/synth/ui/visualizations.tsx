import React from 'react';

interface EnvLike {
  a: number;
  d: number;
  s: number;
  r: number;
  curve?: 'exp' | 'lin';
}

export function isEnvLike(v: unknown): v is EnvLike {
  return (
    Boolean(v) &&
    typeof v === 'object' &&
    !Array.isArray(v) &&
    typeof (v as EnvLike).a === 'number' &&
    typeof (v as EnvLike).d === 'number' &&
    typeof (v as EnvLike).s === 'number' &&
    typeof (v as EnvLike).r === 'number'
  );
}

/** Compact SVG sparkline showing an ADSR envelope curve. */
export function EnvelopeMiniGraph({ env, label }: { env: EnvLike; label: string }) {
  const w = 112;
  const h = 28;
  const pad = 2;
  const innerW = w - pad * 2;
  const innerH = h - pad * 2;

  const sustainHold = 0.25;
  const total = Math.max(0.05, env.a + env.d + sustainHold + env.r);
  const x0 = pad;
  const xA = x0 + (env.a / total) * innerW;
  const xD = xA + (env.d / total) * innerW;
  const xS = xD + (sustainHold / total) * innerW;
  const xR = pad + innerW;

  const y0 = pad + innerH;
  const yPeak = pad;
  const ySus = pad + innerH * (1 - Math.max(0, Math.min(1, env.s)));

  const pts: string[] = [`${x0.toFixed(1)},${y0.toFixed(1)}`];
  if (env.curve === 'lin') {
    pts.push(`${xA.toFixed(1)},${yPeak.toFixed(1)}`);
    pts.push(`${xD.toFixed(1)},${ySus.toFixed(1)}`);
    pts.push(`${xS.toFixed(1)},${ySus.toFixed(1)}`);
    pts.push(`${xR.toFixed(1)},${y0.toFixed(1)}`);
  } else {
    const seg = (xs: number, ys: number, xe: number, ye: number) => {
      for (let i = 1; i <= 4; i++) {
        const u = i / 4;
        const c = (1 - Math.exp(-4.5 * u)) / (1 - Math.exp(-4.5));
        const px = xs + (xe - xs) * u;
        const py = ys + (ye - ys) * c;
        pts.push(`${px.toFixed(1)},${py.toFixed(1)}`);
      }
    };
    seg(x0, y0, xA, yPeak);
    seg(xA, yPeak, xD, ySus);
    pts.push(`${xS.toFixed(1)},${ySus.toFixed(1)}`);
    seg(xS, ySus, xR, y0);
  }

  return (
    <svg
      width={w}
      height={h}
      viewBox={`0 0 ${w} ${h}`}
      role="img"
      aria-label={`${label} envelope shape`}
      style={{
        display: 'block',
        background: 'var(--ct-bg)',
        border: '1px solid var(--ct-border)',
        borderRadius: 4,
      }}
    >
      <polyline
        fill="none"
        stroke="var(--ct-accent)"
        strokeWidth="1.5"
        points={pts.join(' ')}
      />
    </svg>
  );
}

/** Compact partial bar chart for additive `partials` list. */
export function PartialBars({ partials }: { partials: Array<[number, number] | [number, number, number]> }) {
  const shown = partials.slice(0, 32);
  if (shown.length === 0) return null;
  const w = 180;
  const h = 36;
  const barW = Math.max(2, Math.floor((w - 4) / Math.max(1, shown.length)) - 1);

  return (
    <svg
      width={w}
      height={h}
      viewBox={`0 0 ${w} ${h}`}
      role="img"
      aria-label={`Additive partials (${partials.length})`}
      style={{
        display: 'block',
        marginTop: 4,
        background: 'var(--ct-bg)',
        border: '1px solid var(--ct-border)',
        borderRadius: 4,
      }}
    >
      {shown.map((p, idx) => {
        const amp = Math.max(0, Math.min(1, p[1]));
        const bh = Math.max(1, amp * (h - 6));
        const x = 2 + idx * (barW + 1);
        const y = h - 3 - bh;
        return (
          <rect
            key={`${p[0]}-${idx}`}
            x={x}
            y={y}
            width={barW}
            height={bh}
            fill="var(--ct-accent)"
          />
        );
      })}
    </svg>
  );
}
