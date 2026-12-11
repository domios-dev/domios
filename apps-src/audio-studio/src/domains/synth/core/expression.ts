/**
 * A deliberately small arithmetic language for render-time curves. It has no
 * property access, assignment, user functions or ambient scope. Compilation
 * limits both source size and instruction count, bounding evaluation cost.
 * Keeping this parser local avoids bundling a general symbolic maths runtime
 * (and its much larger API surface) into the AudioWorklet.
 */
export interface ExpressionContext { t: number; beat: number; bar: number; phase: number }
type Instruction = { kind: 'number'; value: number } | { kind: 'variable'; name: keyof ExpressionContext | 'x' } | { kind: 'operator'; op: string } | { kind: 'call'; name: string; arity: number };
export type CompiledExpression = readonly Instruction[];
export const EXPRESSION_VARIABLES = Object.freeze(['t', 'beat', 'bar', 'phase', 'x'] as const);
export const EXPRESSION_CONSTANTS = Object.freeze({ pi: Math.PI });
export const EXPRESSION_FUNCTION_ARITIES: Readonly<Record<string, number>> = Object.freeze(
  Object.assign(Object.create(null), { frac: 1, clamp: 3, exp: 1, sin: 1, cos: 1, floor: 1, mod: 2, min: 2, max: 2, lerp: 3, smoothstep: 3 }),
);
const VARIABLES = new Set<string>(EXPRESSION_VARIABLES);

export function compileExpression(source: string): CompiledExpression {
  if (source.length > 1024) throw new Error('Expression exceeds 1024 characters');
  const tokens: string[] = [];
  const token = /\s*(?:(\d+(?:\.\d*)?|\.\d+)(?:([eE][+-]?\d+))?|([A-Za-z_][A-Za-z_0-9]*)|(.))/gy;
  let pos = 0;
  while (pos < source.length) {
    if (/^\s*$/.test(source.slice(pos))) break;
    token.lastIndex = pos;
    const m = token.exec(source);
    if (!m) throw new Error(`Invalid expression at ${pos}`);
    tokens.push(m[1] ? m[1] + (m[2] ?? '') : m[3] ?? m[4]);
    pos = token.lastIndex;
    if (tokens.length > 256) throw new Error('Expression exceeds 256 tokens');
  }
  let i = 0;
  const out: Instruction[] = [];
  const fail = (message: string): never => { throw new Error(`Expression: ${message} at token ${i + 1}`); };
  function primary(): void {
    const item = tokens[i++];
    if (item === undefined) return fail('expected a value');
    if (item === '(') { sum(); if (tokens[i++] !== ')') fail('expected )'); return; }
    if (/^(?:\d|\.)/.test(item)) {
      const value = Number(item);
      if (!Number.isFinite(value)) fail('invalid number');
      out.push({ kind: 'number', value }); return;
    }
    if (Object.hasOwn(EXPRESSION_CONSTANTS, item)) { out.push({ kind: 'number', value: EXPRESSION_CONSTANTS[item as keyof typeof EXPRESSION_CONSTANTS] }); return; }
    if (VARIABLES.has(item)) { out.push({ kind: 'variable', name: item as keyof ExpressionContext | 'x' }); return; }
    if (Object.hasOwn(EXPRESSION_FUNCTION_ARITIES, item)) {
      if (tokens[i++] !== '(') fail('expected (');
      const arity = EXPRESSION_FUNCTION_ARITIES[item];
      for (let n = 0; n < arity; n++) { if (n && tokens[i++] !== ',') fail('expected comma'); sum(); }
      if (tokens[i++] !== ')') fail('expected )');
      out.push({ kind: 'call', name: item, arity }); return;
    }
    fail(`unknown identifier or token "${item}"`);
  }
  function power(): void { primary(); if (tokens[i] === '^') { i++; unary(); out.push({ kind: 'operator', op: '^' }); } }
  function unary(): void { if (tokens[i] === '+' || tokens[i] === '-') { const op = tokens[i++]; unary(); if (op === '-') out.push({ kind: 'operator', op: 'neg' }); } else power(); }
  function product(): void { unary(); while (tokens[i] === '*' || tokens[i] === '/') { const op = tokens[i++]; unary(); out.push({ kind: 'operator', op }); } }
  function sum(): void { product(); while (tokens[i] === '+' || tokens[i] === '-') { const op = tokens[i++]; product(); out.push({ kind: 'operator', op }); } }
  sum();
  if (i !== tokens.length) fail(`unexpected token "${tokens[i]}"`);
  return out;
}

/** Execute a previously compiled expression with finite output; invalid maths yields zero. */
export function evaluateExpression(program: CompiledExpression, context: ExpressionContext): number {
  const stack: number[] = [];
  for (const instruction of program) {
    if (instruction.kind === 'number') stack.push(instruction.value);
    else if (instruction.kind === 'variable') stack.push(instruction.name === 'x' ? context.beat : context[instruction.name]);
    else if (instruction.kind === 'operator') {
      const b = stack.pop()!;
      if (instruction.op === 'neg') { stack.push(-b); continue; }
      const a = stack.pop()!;
      switch (instruction.op) { case '+': stack.push(a + b); break; case '-': stack.push(a - b); break; case '*': stack.push(a * b); break; case '/': stack.push(a / b); break; case '^': stack.push(Math.pow(a, b)); break; }
    } else {
      const args = stack.splice(-instruction.arity);
      const [a, b, c] = args;
      switch (instruction.name) {
        case 'frac': stack.push(a - Math.floor(a)); break;
        case 'clamp': stack.push(Math.min(c, Math.max(b, a))); break;
        case 'exp': stack.push(Math.exp(a)); break;
        case 'sin': stack.push(Math.sin(a)); break;
        case 'cos': stack.push(Math.cos(a)); break;
        case 'floor': stack.push(Math.floor(a)); break;
        case 'mod': stack.push(((a % b) + b) % b); break;
        case 'min': stack.push(Math.min(a, b)); break;
        case 'max': stack.push(Math.max(a, b)); break;
        case 'lerp': stack.push(a + (b - a) * c); break;
        case 'smoothstep': { const x = Math.min(1, Math.max(0, (c - a) / (b - a))); stack.push(x * x * (3 - 2 * x)); break; }
      }
    }
  }
  return Number.isFinite(stack[0]) ? stack[0] : 0;
}
