/**
 * The spreadsheet model: cells, formula evaluation, and a dependency graph that
 * recalculates only what changed, in topological order, detecting cycles.
 */
import { key, parseKey } from './address.js';
import { FormulaError, Node, parseFormula, references, shiftFormula } from './formula.js';

export type Value = number | string | boolean | null | SheetError;

export class SheetError {
  constructor(public readonly code: string, public readonly message = '') {}
  toString(): string {
    return this.code;
  }
}

export const ERR = {
  div0: () => new SheetError('#DIV/0!', 'division by zero'),
  value: (m = 'wrong type') => new SheetError('#VALUE!', m),
  ref: () => new SheetError('#REF!', 'invalid reference'),
  name: (n: string) => new SheetError('#NAME?', `unknown function ${n}`),
  num: () => new SheetError('#NUM!', 'invalid number'),
  circ: () => new SheetError('#CIRC!', 'circular reference'),
  parse: (m: string) => new SheetError('#ERROR!', m),
  na: () => new SheetError('#N/A', 'not available'),
};

interface Cell {
  raw: string;
  ast: Node | null;       // parsed formula, if raw starts with '='
  parseError: SheetError | null;
  value: Value;
  deps: Set<string>;      // cells this one reads
}

type Range = Value[] & { isRange: true };

export class Sheet {
  private cells = new Map<string, Cell>();
  private dependents = new Map<string, Set<string>>(); // reverse edges: who reads me
  private listeners = new Set<(changed: string[]) => void>();
  private undoStack: Array<Array<[string, string]>> = [];
  private redoStack: Array<Array<[string, string]>> = [];
  /** Number of cell evaluations performed (for tests / stats). */
  evaluations = 0;

  constructor(public readonly cols = 26, public readonly rows = 100) {}

  // ---- reading -----------------------------------------------------------------
  raw(k: string): string {
    return this.cells.get(k)?.raw ?? '';
  }

  value(k: string): Value {
    return this.cells.get(k)?.value ?? null;
  }

  display(k: string): string {
    return formatValue(this.value(k));
  }

  keys(): string[] {
    return [...this.cells.keys()];
  }

  onChange(fn: (changed: string[]) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  // ---- writing ------------------------------------------------------------------
  /** Set one cell (records undo). */
  set(k: string, raw: string): void {
    this.setMany([[k, raw]]);
  }

  /** Set several cells as one undoable action and recalculate once. */
  setMany(entries: Array<[string, string]>, record = true): void {
    const before: Array<[string, string]> = entries.map(([k]) => [k, this.raw(k)]);
    const touched: string[] = [];
    for (const [k, raw] of entries) {
      const { col, row } = parseKey(k);
      if (col >= this.cols || row >= this.rows) throw new RangeError(`${k} is outside the sheet`);
      this.write(k, raw);
      touched.push(k);
    }
    if (record) {
      this.undoStack.push(before);
      if (this.undoStack.length > 200) this.undoStack.shift();
      this.redoStack = [];
    }
    const changed = this.recalculate(touched);
    this.listeners.forEach((fn) => fn(changed));
  }

  undo(): boolean {
    const entries = this.undoStack.pop();
    if (!entries) return false;
    this.redoStack.push(entries.map(([k]) => [k, this.raw(k)]));
    this.setMany(entries, false);
    return true;
  }

  redo(): boolean {
    const entries = this.redoStack.pop();
    if (!entries) return false;
    this.undoStack.push(entries.map(([k]) => [k, this.raw(k)]));
    this.setMany(entries, false);
    return true;
  }

  private write(k: string, raw: string): void {
    const old = this.cells.get(k);
    if (old) for (const d of old.deps) this.dependents.get(d)?.delete(k);

    if (raw === '') {
      this.cells.delete(k);
      return;
    }
    const cell: Cell = { raw, ast: null, parseError: null, value: null, deps: new Set() };
    if (raw.startsWith('=')) {
      try {
        cell.ast = parseFormula(raw.slice(1));
        for (const r of references(cell.ast)) {
          if (r.col < this.cols && r.row < this.rows) cell.deps.add(key(r.col, r.row));
        }
      } catch (e) {
        cell.parseError = ERR.parse(e instanceof FormulaError ? e.message : String(e));
      }
    }
    for (const d of cell.deps) {
      if (!this.dependents.has(d)) this.dependents.set(d, new Set());
      this.dependents.get(d)!.add(k);
    }
    this.cells.set(k, cell);
  }

  /**
   * Recalculate the changed cells and everything downstream of them, each
   * exactly once, in dependency order (Kahn's algorithm on the affected subgraph).
   * Cells left over after the sort are on, or downstream of, a cycle.
   */
  private recalculate(changed: string[]): string[] {
    // 1. Collect the affected set: changed cells + transitive dependents.
    const affected = new Set<string>();
    const stack = [...changed];
    while (stack.length) {
      const k = stack.pop()!;
      if (affected.has(k)) continue;
      affected.add(k);
      for (const d of this.dependents.get(k) ?? []) stack.push(d);
    }
    // 2. In-degrees within the affected subgraph.
    const indeg = new Map<string, number>();
    for (const k of affected) {
      let n = 0;
      for (const d of this.cells.get(k)?.deps ?? []) if (affected.has(d)) n++;
      indeg.set(k, n);
    }
    const queue = [...affected].filter((k) => indeg.get(k) === 0);
    const order: string[] = [];
    while (queue.length) {
      const k = queue.shift()!;
      order.push(k);
      for (const d of this.dependents.get(k) ?? []) {
        if (!affected.has(d)) continue;
        const n = indeg.get(d)! - 1;
        indeg.set(d, n);
        if (n === 0) queue.push(d);
      }
    }
    // 3. Evaluate in order; anything not ordered is part of (or fed by) a cycle.
    for (const k of order) this.evaluate(k);
    const done = new Set(order);
    for (const k of affected) {
      if (!done.has(k)) {
        const cell = this.cells.get(k);
        if (cell) cell.value = ERR.circ();
      }
    }
    return [...affected];
  }

  private evaluate(k: string): void {
    const cell = this.cells.get(k);
    if (!cell) return;
    this.evaluations++;
    if (cell.parseError) {
      cell.value = cell.parseError;
    } else if (cell.ast) {
      const v = this.eval(cell.ast);
      cell.value = Array.isArray(v) ? (v.length === 1 ? v[0]! : ERR.value('range used as a value')) : v;
    } else {
      cell.value = parseLiteral(cell.raw);
    }
  }

  // ---- evaluation ------------------------------------------------------------------
  private eval(n: Node): Value | Range {
    switch (n.kind) {
      case 'num':
      case 'str':
      case 'bool':
        return n.value;
      case 'error':
        return new SheetError(n.code);
      case 'ref':
        if (n.ref.col >= this.cols || n.ref.row >= this.rows) return ERR.ref();
        return this.value(key(n.ref.col, n.ref.row));
      case 'range': {
        const out = [] as unknown as Range;
        out.isRange = true;
        for (const r of references(n)) {
          if (r.col >= this.cols || r.row >= this.rows) return ERR.ref();
          out.push(this.value(key(r.col, r.row)));
        }
        return out;
      }
      case 'unary': {
        const v = toNumber(this.scalar(n.arg));
        if (v instanceof SheetError) return v;
        return n.op === '-' ? -v : n.op === '%' ? v / 100 : v;
      }
      case 'binary':
        return this.binary(n.op, this.scalar(n.left), this.scalar(n.right));
      case 'call':
        return this.call(n.name, n.args);
    }
  }

  private scalar(n: Node): Value {
    const v = this.eval(n);
    if (Array.isArray(v)) return v.length === 1 ? v[0]! : ERR.value('range used as a value');
    return v;
  }

  private binary(op: string, a: Value, b: Value): Value {
    if (a instanceof SheetError) return a;
    if (b instanceof SheetError) return b;
    if (op === '&') return toText(a) + toText(b);
    if (['=', '<>', '<', '>', '<=', '>='].includes(op)) {
      const c = compare(a, b);
      return { '=': c === 0, '<>': c !== 0, '<': c < 0, '>': c > 0, '<=': c <= 0, '>=': c >= 0 }[op]!;
    }
    const x = toNumber(a);
    const y = toNumber(b);
    if (x instanceof SheetError) return x;
    if (y instanceof SheetError) return y;
    switch (op) {
      case '+': return x + y;
      case '-': return x - y;
      case '*': return x * y;
      case '/': return y === 0 ? ERR.div0() : x / y;
      case '^': {
        const r = x ** y;
        return Number.isFinite(r) ? r : ERR.num();
      }
      default: return ERR.value(`unknown operator ${op}`);
    }
  }

  /** Flattens arguments (ranges expand) for aggregate functions. */
  private flat(args: Node[]): Value[] {
    const out: Value[] = [];
    for (const a of args) {
      const v = this.eval(a);
      if (Array.isArray(v)) out.push(...v);
      else out.push(v);
    }
    return out;
  }

  private call(name: string, args: Node[]): Value {
    const need = (min: number, max = min): SheetError | null =>
      args.length < min || args.length > max ? ERR.value(`${name} expects ${min === max ? min : `${min}-${max}`} argument(s)`) : null;

    // Lazy functions: only evaluate the branch that is taken.
    if (name === 'IF') {
      const e = need(2, 3);
      if (e) return e;
      const cond = this.scalar(args[0]!);
      if (cond instanceof SheetError) return cond;
      return truthy(cond) ? this.scalar(args[1]!) : args[2] ? this.scalar(args[2]) : false;
    }
    if (name === 'IFERROR') {
      const e = need(2);
      if (e) return e;
      const v = this.scalar(args[0]!);
      return v instanceof SheetError ? this.scalar(args[1]!) : v;
    }

    const values = this.flat(args);
    const firstError = values.find((v): v is SheetError => v instanceof SheetError);
    // Aggregates skip text and blanks in ranges, like Excel.
    const nums = () => values.filter((v): v is number => typeof v === 'number');

    switch (name) {
      case 'SUM': return firstError ?? nums().reduce((s, x) => s + x, 0);
      case 'PRODUCT': return firstError ?? nums().reduce((s, x) => s * x, 1);
      case 'AVERAGE': case 'AVG': {
        if (firstError) return firstError;
        const xs = nums();
        return xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : ERR.div0();
      }
      case 'MIN': return firstError ?? (nums().length ? Math.min(...nums()) : 0);
      case 'MAX': return firstError ?? (nums().length ? Math.max(...nums()) : 0);
      case 'COUNT': return nums().length;
      case 'COUNTA': return values.filter((v) => v !== null && v !== '').length;
      case 'MEDIAN': {
        if (firstError) return firstError;
        const xs = nums().sort((p, q) => p - q);
        if (!xs.length) return ERR.num();
        const m = xs.length >> 1;
        return xs.length % 2 ? xs[m]! : (xs[m - 1]! + xs[m]!) / 2;
      }
      case 'AND': return firstError ?? values.filter((v) => v !== null).every(truthy);
      case 'OR': return firstError ?? values.some(truthy);
      case 'CONCAT': return firstError ?? values.map(toText).join('');
      default: break;
    }

    // Scalar functions
    const sv = args.map((a) => this.scalar(a));
    const err = sv.find((v): v is SheetError => v instanceof SheetError);
    if (err) return err;
    const num = (i: number) => toNumber(sv[i] ?? null);
    const numericOp = (f: (...x: number[]) => number, min: number, max = min): Value => {
      const e = need(min, max);
      if (e) return e;
      const xs = sv.map((_, i) => num(i));
      const bad = xs.find((x): x is SheetError => x instanceof SheetError);
      if (bad) return bad;
      const r = f(...(xs as number[]));
      return Number.isFinite(r) ? r : ERR.num();
    };
    switch (name) {
      case 'ABS': return numericOp(Math.abs, 1);
      case 'SQRT': return numericOp((x) => (x < 0 ? NaN : Math.sqrt(x)), 1);
      case 'POWER': return numericOp((x, y) => x ** y, 2);
      case 'MOD': return numericOp((x, y) => (y === 0 ? NaN : x - y * Math.floor(x / y)), 2);
      case 'ROUND': return numericOp((x, d = 0) => {
        const f = 10 ** Math.trunc(d);
        return Math.sign(x) * Math.round(Math.abs(x) * f + 1e-9) / f; // round half away from zero
      }, 1, 2);
      case 'FLOOR': return numericOp(Math.floor, 1);
      case 'CEILING': return numericOp(Math.ceil, 1);
      case 'NOT': return need(1) ?? !truthy(sv[0]!);
      case 'LEN': return need(1) ?? toText(sv[0]!).length;
      case 'UPPER': return need(1) ?? toText(sv[0]!).toUpperCase();
      case 'LOWER': return need(1) ?? toText(sv[0]!).toLowerCase();
      case 'TRIM': return need(1) ?? toText(sv[0]!).trim().replace(/\s+/g, ' ');
      case 'LEFT': return need(1, 2) ?? toText(sv[0]!).slice(0, sv.length > 1 ? Number(num(1)) : 1);
      case 'RIGHT': {
        const e = need(1, 2);
        if (e) return e;
        const s = toText(sv[0]!);
        const k = sv.length > 1 ? Number(num(1)) : 1;
        return k <= 0 ? '' : s.slice(-k);
      }
      case 'PI': return need(0) ?? Math.PI;
      case 'NA': return ERR.na();
      default: return ERR.name(name);
    }
  }

  // ---- clipboard & import/export --------------------------------------------------------
  /** Raw contents to paste `src` at `dst`, with relative references shifted. */
  shiftedRaw(src: string, dst: string): string {
    const raw = this.raw(src);
    if (!raw.startsWith('=')) return raw;
    const a = parseKey(src);
    const b = parseKey(dst);
    try {
      return '=' + shiftFormula(raw.slice(1), b.col - a.col, b.row - a.row);
    } catch {
      return raw;
    }
  }

  toCSV(): string {
    let maxC = -1;
    let maxR = -1;
    for (const k of this.cells.keys()) {
      const { col, row } = parseKey(k);
      maxC = Math.max(maxC, col);
      maxR = Math.max(maxR, row);
    }
    const lines: string[] = [];
    for (let r = 0; r <= maxR; r++) {
      const row: string[] = [];
      for (let c = 0; c <= maxC; c++) {
        const s = this.display(key(c, r));
        row.push(/[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
      }
      lines.push(row.join(','));
    }
    return lines.join('\n');
  }

  serialize(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [k, c] of this.cells) out[k] = c.raw;
    return out;
  }

  load(data: Record<string, string>): void {
    for (const k of [...this.cells.keys()]) this.write(k, '');
    const entries = Object.entries(data);
    for (const [k, raw] of entries) this.write(k, raw);
    this.undoStack = [];
    this.redoStack = [];
    const changed = this.recalculate(entries.map(([k]) => k));
    this.listeners.forEach((fn) => fn(changed));
  }
}

// ---- value helpers --------------------------------------------------------------------------

export function parseLiteral(raw: string): Value {
  const t = raw.trim();
  if (t === '') return null;
  if (/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?%?$/.test(t)) {
    return t.endsWith('%') ? Number(t.slice(0, -1)) / 100 : Number(t);
  }
  const up = t.toUpperCase();
  if (up === 'TRUE' || up === 'FALSE') return up === 'TRUE';
  return raw;
}

function toNumber(v: Value): number | SheetError {
  if (v instanceof SheetError) return v;
  if (v === null || v === '') return 0;
  if (typeof v === 'number') return v;
  if (typeof v === 'boolean') return v ? 1 : 0;
  const n = Number(v);
  return Number.isNaN(n) ? ERR.value(`"${v}" is not a number`) : n;
}

function toText(v: Value): string {
  if (v === null) return '';
  if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
  if (typeof v === 'number') return formatNumber(v);
  return String(v);
}

function truthy(v: Value): boolean {
  if (typeof v === 'string') return v.length > 0 && v.toUpperCase() !== 'FALSE';
  return Boolean(v) && !(v instanceof SheetError);
}

/** Excel-like ordering: numbers < text < booleans; text is case-insensitive. */
function compare(a: Value, b: Value): number {
  const rank = (v: Value) => (v === null ? 0 : typeof v === 'number' ? 1 : typeof v === 'string' ? 2 : 3);
  if (a === null && typeof b === 'number') a = 0;
  if (b === null && typeof a === 'number') b = 0;
  if (a === null && typeof b === 'string') a = '';
  if (b === null && typeof a === 'string') b = '';
  const ra = rank(a);
  const rb = rank(b);
  if (ra !== rb) return ra - rb;
  if (typeof a === 'string' && typeof b === 'string') {
    const x = a.toLowerCase();
    const y = b.toLowerCase();
    return x < y ? -1 : x > y ? 1 : 0;
  }
  const x = Number(a);
  const y = Number(b);
  return x < y ? -1 : x > y ? 1 : 0;
}

export function formatNumber(n: number): string {
  if (Number.isInteger(n)) return String(n);
  const s = n.toPrecision(12);
  return String(Number(s));
}

export function formatValue(v: Value): string {
  if (v === null) return '';
  if (v instanceof SheetError) return v.code;
  return toText(v);
}
