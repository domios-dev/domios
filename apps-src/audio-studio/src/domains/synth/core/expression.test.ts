import { describe, expect, it } from 'vitest';
import { compileExpression, evaluateExpression } from './expression';

const context = { t: 0.1, beat: 2.5, bar: 0.625, phase: 0.25 };
describe('bounded curve expressions', () => {
  it('evaluates deterministic kick and glide shapes', () => {
    const kick = compileExpression('12*(1.5*exp(-14*t)-2.1)');
    expect(evaluateExpression(kick, context)).toBeCloseTo(12 * (1.5 * Math.exp(-1.4) - 2.1));
    expect(evaluateExpression(kick, context)).toBe(evaluateExpression(kick, context));
    const glide = compileExpression('lerp(0, 7, clamp((phase-0.8)/0.2, 0, 1))');
    expect(evaluateExpression(glide, { ...context, phase: 0.9 })).toBeCloseTo(3.5);
  });
  it('supports phase functions and arithmetic precedence', () => {
    expect(evaluateExpression(compileExpression('-2^2 + frac(beat/2) + mod(-1, 4)'), context)).toBeCloseTo(-0.75);
    expect(evaluateExpression(compileExpression('smoothstep(0,1,phase)'), context)).toBeCloseTo(0.15625);
    expect(evaluateExpression(compileExpression('x - beat'), context)).toBe(0);
    expect(evaluateExpression(compileExpression('0.5 - 0.5*cos(2*pi*x)'), context)).toBeCloseTo(1);
  });
  it('rejects globals, malformed expressions and excessive input', () => {
    for (const source of ['globalThis', 't.constructor', 'sin()', '1 +', 'a=1', '1'.repeat(1025), '('.repeat(257) + '1' + ')'.repeat(257)]) {
      expect(() => compileExpression(source)).toThrow(/Expression/);
    }
    expect(evaluateExpression(compileExpression('1/0'), context)).toBe(0);
  });
});
