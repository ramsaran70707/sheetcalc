/** Browser UI: grid, selection, editing, formula bar, clipboard, undo/redo, persistence. */
import { colName, key, parseKey } from './address.js';
import { Sheet, SheetError } from './sheet.js';

const COLS = 26;
const ROWS = 100;
const STORAGE_KEY = 'sheetcalc:v1';

const sheet = new Sheet(COLS, ROWS);
const grid = document.getElementById('grid') as HTMLTableElement;
const bar = document.getElementById('formula') as HTMLInputElement;
const nameBox = document.getElementById('cell-name') as HTMLSpanElement;
const status = document.getElementById('status') as HTMLSpanElement;

let sel = { col: 0, row: 0 };
let anchor = { col: 0, row: 0 }; // for shift-selection ranges
let editing: HTMLInputElement | null = null;
let clipboard: { cells: Array<{ dc: number; dr: number; src: string }>; cut: boolean } | null = null;
const tds: HTMLTableCellElement[][] = [];

// ---- build the grid --------------------------------------------------------------
function build(): void {
  const thead = grid.createTHead().insertRow();
  thead.appendChild(document.createElement('th'));
  for (let c = 0; c < COLS; c++) {
    const th = document.createElement('th');
    th.textContent = colName(c);
    thead.appendChild(th);
  }
  const body = grid.createTBody();
  for (let r = 0; r < ROWS; r++) {
    const tr = body.insertRow();
    const th = document.createElement('th');
    th.textContent = String(r + 1);
    tr.appendChild(th);
    tds.push([]);
    for (let c = 0; c < COLS; c++) {
      const td = tr.insertCell();
      td.dataset.col = String(c);
      td.dataset.row = String(r);
      tds[r]!.push(td);
    }
  }
}

function render(keys: string[]): void {
  for (const k of keys) {
    const { col, row } = parseKey(k);
    const td = tds[row]?.[col];
    if (!td) continue;
    const v = sheet.value(k);
    td.textContent = sheet.display(k);
    td.classList.toggle('num', typeof v === 'number');
    td.classList.toggle('err', v instanceof SheetError);
    td.classList.toggle('formula', sheet.raw(k).startsWith('='));
    td.title = v instanceof SheetError ? `${v.code} ${v.message}` : '';
  }
}

function selectionRect() {
  return {
    c0: Math.min(sel.col, anchor.col), c1: Math.max(sel.col, anchor.col),
    r0: Math.min(sel.row, anchor.row), r1: Math.max(sel.row, anchor.row),
  };
}

function paintSelection(): void {
  grid.querySelectorAll('.sel, .in-range').forEach((el) => el.classList.remove('sel', 'in-range'));
  const { c0, c1, r0, r1 } = selectionRect();
  for (let r = r0; r <= r1; r++) for (let c = c0; c <= c1; c++) tds[r]![c]!.classList.add('in-range');
  const td = tds[sel.row]![sel.col]!;
  td.classList.add('sel');
  td.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  const k = key(sel.col, sel.row);
  nameBox.textContent = c0 === c1 && r0 === r1 ? k : `${key(c0, r0)}:${key(c1, r1)}`;
  if (document.activeElement !== bar) bar.value = sheet.raw(k);
  const v = sheet.value(k);
  status.textContent = v instanceof SheetError && v.message ? `${v.code}: ${v.message}` : rangeSummary();
}

function rangeSummary(): string {
  const { c0, c1, r0, r1 } = selectionRect();
  if (c0 === c1 && r0 === r1) return '';
  const nums: number[] = [];
  for (let r = r0; r <= r1; r++) for (let c = c0; c <= c1; c++) {
    const v = sheet.value(key(c, r));
    if (typeof v === 'number') nums.push(v);
  }
  if (!nums.length) return '';
  const sum = nums.reduce((a, b) => a + b, 0);
  return `Sum: ${+sum.toFixed(10)}   Average: ${+(sum / nums.length).toFixed(10)}   Count: ${nums.length}`;
}

function select(col: number, row: number, extend = false): void {
  sel = { col: Math.max(0, Math.min(COLS - 1, col)), row: Math.max(0, Math.min(ROWS - 1, row)) };
  if (!extend) anchor = { ...sel };
  paintSelection();
}

// ---- editing -----------------------------------------------------------------------
function startEdit(initial?: string): void {
  const td = tds[sel.row]![sel.col]!;
  const input = document.createElement('input');
  editing = input;
  input.className = 'editor';
  input.value = initial ?? sheet.raw(key(sel.col, sel.row));
  td.textContent = '';
  td.appendChild(input);
  input.focus();
  input.addEventListener('input', () => { bar.value = input.value; });
  // Clicking elsewhere commits; ignore the blur caused by our own remove().
  input.addEventListener('blur', () => { if (editing === input) commit(); });
}

function commit(move?: { dc: number; dr: number }): void {
  if (!editing) return;
  const input = editing;
  const value = input.value;
  const k = key(sel.col, sel.row);
  editing = null; // clear first: remove() fires blur
  input.remove();
  if (value !== sheet.raw(k)) sheet.set(k, value);
  else render([k]);
  if (move) select(sel.col + move.dc, sel.row + move.dr);
  else paintSelection();
  grid.focus();
}

function cancelEdit(): void {
  if (!editing) return;
  const input = editing;
  editing = null;
  input.remove();
  render([key(sel.col, sel.row)]);
  paintSelection();
  grid.focus();
}

// ---- clipboard -----------------------------------------------------------------------
function copy(cut: boolean): string {
  const { c0, c1, r0, r1 } = selectionRect();
  const cells = [];
  const lines: string[] = [];
  for (let r = r0; r <= r1; r++) {
    const row: string[] = [];
    for (let c = c0; c <= c1; c++) {
      cells.push({ dc: c - c0, dr: r - r0, src: key(c, r) });
      row.push(sheet.display(key(c, r)));
    }
    lines.push(row.join('\t'));
  }
  clipboard = { cells, cut };
  return lines.join('\n');
}

function paste(text: string | null): void {
  const entries: Array<[string, string]> = [];
  if (clipboard && (text === null || text === clipboardText())) {
    for (const { dc, dr, src } of clipboard.cells) {
      const c = sel.col + dc;
      const r = sel.row + dr;
      if (c >= COLS || r >= ROWS) continue;
      // Cut moves formulas unchanged; copy shifts relative references.
      entries.push([key(c, r), clipboard.cut ? sheet.raw(src) : sheet.shiftedRaw(src, key(c, r))]);
    }
    if (clipboard.cut) {
      const targets = new Set(entries.map(([k]) => k));
      for (const { src } of clipboard.cells) if (!targets.has(src)) entries.unshift([src, '']);
      clipboard = null;
    }
  } else if (text) {
    text.replace(/\r/g, '').split('\n').forEach((line, dr) => {
      line.split('\t').forEach((cell, dc) => {
        if (sel.col + dc < COLS && sel.row + dr < ROWS) entries.push([key(sel.col + dc, sel.row + dr), cell]);
      });
    });
  }
  if (entries.length) sheet.setMany(entries);
}

function clipboardText(): string {
  if (!clipboard) return '';
  const rows = new Map<number, string[]>();
  for (const { dr, src } of clipboard.cells) {
    if (!rows.has(dr)) rows.set(dr, []);
    rows.get(dr)!.push(sheet.display(src));
  }
  return [...rows.values()].map((r) => r.join('\t')).join('\n');
}

// ---- events ---------------------------------------------------------------------------
function wire(): void {
  grid.tabIndex = 0;
  let dragging = false;
  grid.addEventListener('mousedown', (e) => {
    const td = (e.target as HTMLElement).closest('td');
    if (!td || td.contains(editing)) return;
    if (editing) commit();
    select(Number(td.dataset.col), Number(td.dataset.row), e.shiftKey);
    dragging = true;
    grid.focus();
    e.preventDefault();
  });
  grid.addEventListener('mouseover', (e) => {
    const td = (e.target as HTMLElement).closest('td');
    if (dragging && td) select(Number(td.dataset.col), Number(td.dataset.row), true);
  });
  window.addEventListener('mouseup', () => { dragging = false; });
  grid.addEventListener('dblclick', () => startEdit());

  grid.addEventListener('keydown', (e) => {
    if (editing) {
      if (e.key === 'Enter') { e.preventDefault(); commit({ dc: 0, dr: e.shiftKey ? -1 : 1 }); }
      else if (e.key === 'Tab') { e.preventDefault(); commit({ dc: e.shiftKey ? -1 : 1, dr: 0 }); }
      else if (e.key === 'Escape') cancelEdit();
      return;
    }
    const mod = e.ctrlKey || e.metaKey;
    const moves: Record<string, [number, number]> = { ArrowUp: [0, -1], ArrowDown: [0, 1], ArrowLeft: [-1, 0], ArrowRight: [1, 0] };
    if (moves[e.key]) {
      e.preventDefault();
      const [dc, dr] = moves[e.key]!;
      select(sel.col + dc, sel.row + dr, e.shiftKey);
    } else if (e.key === 'Enter' || e.key === 'F2') {
      e.preventDefault();
      startEdit();
    } else if (e.key === 'Tab') {
      e.preventDefault();
      select(sel.col + (e.shiftKey ? -1 : 1), sel.row);
    } else if (e.key === 'Delete' || e.key === 'Backspace') {
      e.preventDefault();
      const { c0, c1, r0, r1 } = selectionRect();
      const entries: Array<[string, string]> = [];
      for (let r = r0; r <= r1; r++) for (let c = c0; c <= c1; c++) entries.push([key(c, r), '']);
      sheet.setMany(entries);
    } else if (mod && e.key.toLowerCase() === 'z') {
      e.preventDefault();
      if (e.shiftKey) sheet.redo(); else sheet.undo();
    } else if (mod && e.key.toLowerCase() === 'y') {
      e.preventDefault();
      sheet.redo();
    } else if (!mod && e.key.length === 1) {
      startEdit(''); // typing replaces the cell, like Excel
    }
  });

  document.addEventListener('copy', (e) => {
    if (editing || document.activeElement === bar) return;
    e.clipboardData?.setData('text/plain', copy(false));
    e.preventDefault();
  });
  document.addEventListener('cut', (e) => {
    if (editing || document.activeElement === bar) return;
    e.clipboardData?.setData('text/plain', copy(true));
    e.preventDefault();
  });
  document.addEventListener('paste', (e) => {
    if (editing || document.activeElement === bar) return;
    paste(e.clipboardData?.getData('text/plain') ?? null);
    e.preventDefault();
  });

  bar.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      sheet.set(key(sel.col, sel.row), bar.value);
      select(sel.col, sel.row + 1);
      grid.focus();
    } else if (e.key === 'Escape') {
      bar.value = sheet.raw(key(sel.col, sel.row));
      grid.focus();
    }
  });

  document.getElementById('undo')!.addEventListener('click', () => sheet.undo());
  document.getElementById('redo')!.addEventListener('click', () => sheet.redo());
  document.getElementById('export')!.addEventListener('click', () => {
    const blob = new Blob([sheet.toCSV()], { type: 'text/csv' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'sheet.csv';
    a.click();
    URL.revokeObjectURL(a.href);
  });
  document.getElementById('clear')!.addEventListener('click', () => {
    if (confirm('Clear every cell?')) sheet.setMany(sheet.keys().map((k) => [k, ''] as [string, string]));
  });
  document.getElementById('sample')!.addEventListener('click', () => sheet.load(SAMPLE));

  sheet.onChange((changed) => {
    render(changed);
    paintSelection();
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(sheet.serialize()));
    } catch {
      /* storage unavailable (private mode, sandbox): keep working in memory */
    }
  });
}

const SAMPLE: Record<string, string> = {
  A1: 'Item', B1: 'Qty', C1: 'Price', D1: 'Total', F1: 'Summary',
  A2: 'Coffee beans', B2: '3', C2: '12.5', D2: '=B2*C2',
  A3: 'Oat milk', B3: '6', C3: '2.25', D3: '=B3*C3',
  A4: 'Croissants', B4: '12', C4: '1.8', D4: '=B4*C4',
  A5: 'Sugar', B5: '2', C5: '3.1', D5: '=B5*C5',
  A6: 'Cups', B6: '200', C6: '0.08', D6: '=B6*C6',
  F2: 'Subtotal', G2: '=SUM(D2:D6)',
  F3: 'Tax rate', G3: '8%',
  F4: 'Tax', G4: '=ROUND(G2*G3, 2)',
  F5: 'Total', G5: '=G2+G4',
  F6: 'Priciest', G6: '=MAX(C2:C6)',
  F7: 'Big order?', G7: '=IF(G5>100, "yes", "no")',
  F8: 'Items', G8: '=COUNT(B2:B6) & " lines"',
};

function init(): void {
  build();
  wire();
  let saved: Record<string, string> | null = null;
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    saved = raw ? JSON.parse(raw) : null;
  } catch {
    saved = null;
  }
  sheet.load(saved && Object.keys(saved).length ? saved : SAMPLE);
  select(0, 0);
  grid.focus();
}

init();
