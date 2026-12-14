/** Cell addressing: "B3" <-> {col: 1, row: 2}, with $-absolute markers for formulas. */

export interface CellRef {
  col: number; // 0-based
  row: number; // 0-based
  absCol?: boolean;
  absRow?: boolean;
}

export function colName(col: number): string {
  let s = '';
  let n = col + 1;
  while (n > 0) {
    const r = (n - 1) % 26;
    s = String.fromCharCode(65 + r) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

export function colIndex(name: string): number {
  let n = 0;
  for (const ch of name.toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

const REF_RE = /^(\$?)([A-Za-z]{1,3})(\$?)([1-9][0-9]{0,6})$/;

export function parseRef(text: string): CellRef | null {
  const m = REF_RE.exec(text);
  if (!m) return null;
  return { absCol: m[1] === '$', col: colIndex(m[2]!), absRow: m[3] === '$', row: Number(m[4]) - 1 };
}

export function refToString(r: CellRef): string {
  return `${r.absCol ? '$' : ''}${colName(r.col)}${r.absRow ? '$' : ''}${r.row + 1}`;
}

/** Canonical key used to store cells ("A1"). */
export function key(col: number, row: number): string {
  return colName(col) + (row + 1);
}

export function parseKey(k: string): { col: number; row: number } {
  const r = parseRef(k);
  if (!r) throw new Error(`bad cell key ${k}`);
  return { col: r.col, row: r.row };
}
