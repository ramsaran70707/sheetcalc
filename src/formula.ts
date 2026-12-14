/**
 * Formula language: tokenizer + Pratt parser producing an AST.
 *
 *   =SUM(A1:A10) * 2 + IF(B1 > 0, "pos", "neg") & "!"
 *
 * Precedence (low -> high): comparison < & < + - < * / < ^ < unary - < % (postfix)
 */
import { CellRef, parseRef, refToString } from './address.js';

export type Node =
  | { kind: 'num'; value: number }
  | { kind: 'str'; value: string }
  | { kind: 'bool'; value: boolean }
  | { kind: 'ref'; ref: CellRef }
  | { kind: 'range'; from: CellRef; to: CellRef }
  | { kind: 'unary'; op: '-' | '+' | '%'; arg: Node }
  | { kind: 'binary'; op: string; left: Node; right: Node }
  | { kind: 'call'; name: string; args: Node[] }
  | { kind: 'error'; code: string };

export class FormulaError extends Error {}

type Tok = { t: 'num' | 'str' | 'ident' | 'op' | 'eof'; v: string; pos: number };

function tokenize(src: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (c === ' ' || c === '\t' || c === '\n') {
      i++;
      continue;
    }
    if (/[0-9.]/.test(c)) {
      const m = /^(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?/.exec(src.slice(i));
      if (!m) throw new FormulaError(`bad number at ${i}`);
      out.push({ t: 'num', v: m[0], pos: i });
      i += m[0].length;
      continue;
    }
    if (c === '"') {
      let j = i + 1;
      let s = '';
      while (j < src.length) {
        if (src[j] === '"') {
          if (src[j + 1] === '"') { // "" is an escaped quote
            s += '"';
            j += 2;
            continue;
          }
          break;
        }
        s += src[j++];
      }
      if (j >= src.length) throw new FormulaError('unterminated string');
      out.push({ t: 'str', v: s, pos: i });
      i = j + 1;
      continue;
    }
    if (/[A-Za-z_$]/.test(c)) {
      const m = /^[A-Za-z_$][A-Za-z0-9_.$]*/.exec(src.slice(i))!;
      out.push({ t: 'ident', v: m[0], pos: i });
      i += m[0].length;
      continue;
    }
    if (c === '#') { // error literal like #REF!
      const m = /^#[A-Z/0]+[!?]?/.exec(src.slice(i));
      if (m) {
        out.push({ t: 'ident', v: m[0], pos: i });
        i += m[0].length;
        continue;
      }
    }
    const two = src.slice(i, i + 2);
    if (['<=', '>=', '<>'].includes(two)) {
      out.push({ t: 'op', v: two, pos: i });
      i += 2;
      continue;
    }
    if ('+-*/^&=<>(),:%'.includes(c)) {
      out.push({ t: 'op', v: c, pos: i });
      i++;
      continue;
    }
    throw new FormulaError(`unexpected character '${c}'`);
  }
  out.push({ t: 'eof', v: '', pos: src.length });
  return out;
}

const INFIX: Record<string, number> = {
  '=': 1, '<>': 1, '<': 1, '>': 1, '<=': 1, '>=': 1,
  '&': 2,
  '+': 3, '-': 3,
  '*': 4, '/': 4,
  '^': 5,
};

export function parseFormula(src: string): Node {
  const toks = tokenize(src);
  let p = 0;
  const peek = () => toks[p]!;
  const next = () => toks[p++]!;
  const expect = (v: string) => {
    const t = next();
    if (t.v !== v) throw new FormulaError(`expected '${v}' but found '${t.v || 'end'}'`);
  };

  function expr(minBp: number): Node {
    let left = prefix();
    for (;;) {
      const t = peek();
      if (t.t === 'op' && t.v === '%') { // postfix percent
        next();
        left = { kind: 'unary', op: '%', arg: left };
        continue;
      }
      const bp = t.t === 'op' ? INFIX[t.v] : undefined;
      if (bp === undefined || bp <= minBp) break;
      next();
      // '^' is right-associative
      const right = expr(t.v === '^' ? bp - 1 : bp);
      left = { kind: 'binary', op: t.v, left, right };
    }
    return left;
  }

  function prefix(): Node {
    const t = next();
    if (t.t === 'num') return { kind: 'num', value: Number(t.v) };
    if (t.t === 'str') return { kind: 'str', value: t.v };
    if (t.t === 'op' && (t.v === '-' || t.v === '+')) return { kind: 'unary', op: t.v, arg: expr(5.5) };
    if (t.t === 'op' && t.v === '(') {
      const e = expr(0);
      expect(')');
      return e;
    }
    if (t.t === 'ident') {
      if (t.v.startsWith('#')) return { kind: 'error', code: t.v };
      const upper = t.v.toUpperCase();
      if (peek().v === '(') {
        next();
        const args: Node[] = [];
        if (peek().v !== ')') {
          do args.push(expr(0));
          while (peek().v === ',' && next());
        }
        expect(')');
        return { kind: 'call', name: upper, args };
      }
      if (upper === 'TRUE' || upper === 'FALSE') return { kind: 'bool', value: upper === 'TRUE' };
      const ref = parseRef(t.v);
      if (ref) {
        if (peek().v === ':') {
          next();
          const t2 = next();
          const ref2 = t2.t === 'ident' ? parseRef(t2.v) : null;
          if (!ref2) throw new FormulaError('bad range');
          return { kind: 'range', from: ref, to: ref2 };
        }
        return { kind: 'ref', ref };
      }
      throw new FormulaError(`unknown name '${t.v}'`);
    }
    throw new FormulaError(t.t === 'eof' ? 'unexpected end of formula' : `unexpected '${t.v}'`);
  }

  const result = expr(0);
  if (peek().t !== 'eof') throw new FormulaError(`unexpected '${peek().v}'`);
  return result;
}

/** Every cell a formula reads (ranges expanded), as {col,row} pairs. */
export function references(node: Node, out: { col: number; row: number }[] = []): { col: number; row: number }[] {
  switch (node.kind) {
    case 'ref':
      out.push({ col: node.ref.col, row: node.ref.row });
      break;
    case 'range': {
      const c0 = Math.min(node.from.col, node.to.col);
      const c1 = Math.max(node.from.col, node.to.col);
      const r0 = Math.min(node.from.row, node.to.row);
      const r1 = Math.max(node.from.row, node.to.row);
      for (let c = c0; c <= c1; c++) for (let r = r0; r <= r1; r++) out.push({ col: c, row: r });
      break;
    }
    case 'unary':
      references(node.arg, out);
      break;
    case 'binary':
      references(node.left, out);
      references(node.right, out);
      break;
    case 'call':
      node.args.forEach((a) => references(a, out));
      break;
    default:
      break;
  }
  return out;
}

/**
 * Rewrites a formula for copy/paste: relative references move by (dc, dr),
 * $-absolute parts stay. References pushed off the sheet become #REF!.
 */
export function shiftFormula(src: string, dc: number, dr: number): string {
  // Operate on the token stream so strings and function names are untouched.
  const toks = tokenize(src);
  let out = '';
  let last = 0;
  for (const t of toks) {
    if (t.t !== 'ident') continue;
    const ref = parseRef(t.v);
    if (!ref) continue;
    const moved = { ...ref, col: ref.absCol ? ref.col : ref.col + dc, row: ref.absRow ? ref.row : ref.row + dr };
    out += src.slice(last, t.pos) + (moved.col < 0 || moved.row < 0 ? '#REF!' : refToString(moved));
    last = t.pos + t.v.length;
  }
  return out + src.slice(last);
}
