import test from 'node:test';
import assert from 'node:assert/strict';

import { Sheet, SheetError } from '../dist/sheet.js';
import { parseFormula, shiftFormula } from '../dist/formula.js';
import { colIndex, colName, parseRef } from '../dist/address.js';

const val = (s, k) => {
  const v = s.value(k);
  return v instanceof SheetError ? v.code : v;
};

function sheetWith(cells) {
  const s = new Sheet(26, 100);
  s.setMany(Object.entries(cells));
  return s;
}

test('column names and references', () => {
  for (const [i, n] of [[0, 'A'], [25, 'Z'], [26, 'AA'], [51, 'AZ'], [701, 'ZZ'], [702, 'AAA']]) {
    assert.equal(colName(i), n);
    assert.equal(colIndex(n), i);
  }
  assert.deepEqual(parseRef('$B$12'), { absCol: true, col: 1, absRow: true, row: 11 });
  assert.equal(parseRef('B0'), null);
  assert.equal(parseRef('SUM'), null);
});

test('operator precedence and associativity', () => {
  const cases = {
    '=1+2*3': 7, '=(1+2)*3': 9, '=2^3^2': 512, '=-2^2': 4, '=10-4-3': 3, '=2*50%': 1,
    '=1+2&"x"': '3x', '="a"&"b"&1': 'ab1', '=3>2': true, '=2<>2': false, '="abc"="ABC"': true, '=1/4': 0.25,
  };
  const s = new Sheet();
  for (const [f, expected] of Object.entries(cases)) {
    s.set('A1', f);
    assert.deepEqual(val(s, 'A1'), expected, f);
  }
});

test('literals: numbers, percents, booleans, text', () => {
  const s = sheetWith({ A1: '42', A2: '-3.5e2', A3: '15%', A4: 'true', A5: 'hello', A6: '007x' });
  assert.equal(val(s, 'A1'), 42);
  assert.equal(val(s, 'A2'), -350);
  assert.equal(val(s, 'A3'), 0.15);
  assert.equal(val(s, 'A4'), true);
  assert.equal(val(s, 'A5'), 'hello');
  assert.equal(val(s, 'A6'), '007x');
});

test('functions', () => {
  const s = sheetWith({
    A1: '1', A2: '2', A3: '3', A4: 'text', A5: '',
    B1: '=SUM(A1:A5)', B2: '=AVERAGE(A1:A4)', B3: '=MIN(A1:A3)', B4: '=MAX(A1:A3, 10)', B5: '=COUNT(A1:A5)',
    B6: '=COUNTA(A1:A5)', B7: '=MEDIAN(A1:A3, 100)', B8: '=ROUND(2.345, 2)', B9: '=ROUND(-2.5)',
    C1: '=IF(A1>0, "pos", "neg")', C2: '=AND(TRUE, A1=1)', C3: '=OR(FALSE, A2>5)', C4: '=NOT(A1)',
    C5: '=CONCAT(A1:A3, "!")', C6: '=LEN("hello")', C7: '=UPPER(LEFT("world", 3))', C8: '=RIGHT("world", 2)',
    C9: '=MOD(-7, 3)', C10: '=SQRT(16)+ABS(-1)', C11: '=POWER(2, 10)', C12: '=TRIM("  a   b ")',
    C13: '=IFERROR(1/0, "safe")', C14: '=PRODUCT(A1:A3, 2)',
  });
  const expected = {
    B1: 6, B2: 2, B3: 1, B4: 10, B5: 3, B6: 4, B7: 2.5, B8: 2.35, B9: -3,
    C1: 'pos', C2: true, C3: false, C4: false, C5: '123!', C6: 5, C7: 'WOR', C8: 'ld',
    C9: 2, C10: 5, C11: 1024, C12: 'a b', C13: 'safe', C14: 12,
  };
  for (const [k, v] of Object.entries(expected)) assert.deepEqual(val(s, k), v, `${k} = ${s.raw(k)}`);
});

test('errors propagate with the right codes', () => {
  const s = sheetWith({
    A1: '=1/0', A2: '=A1+1', A3: '=FOO(1)', A4: '="x"*2', A5: '=SQRT(-1)', A6: '=SUM(1,',
    A7: '=A2&"!"', A8: '=IF(1/0, 1, 2)', A9: '=AA1000', A10: '=NA()',
  });
  assert.equal(val(s, 'A1'), '#DIV/0!');
  assert.equal(val(s, 'A2'), '#DIV/0!', 'errors flow through dependents');
  assert.equal(val(s, 'A3'), '#NAME?');
  assert.equal(val(s, 'A4'), '#VALUE!');
  assert.equal(val(s, 'A5'), '#NUM!');
  assert.equal(val(s, 'A6'), '#ERROR!');
  assert.equal(val(s, 'A7'), '#DIV/0!');
  assert.equal(val(s, 'A8'), '#DIV/0!');
  assert.equal(val(s, 'A9'), '#REF!', 'reference outside the 100-row sheet');
  assert.equal(val(s, 'A10'), '#N/A');
});

test('IF is lazy: the untaken branch is never evaluated', () => {
  const s = sheetWith({ A1: '=IF(TRUE, 1, 1/0)', A2: '=IF(FALSE, NOPE(), "ok")' });
  assert.equal(val(s, 'A1'), 1);
  assert.equal(val(s, 'A2'), 'ok');
});

test('dependents update automatically', () => {
  const s = sheetWith({ A1: '10', B1: '=A1*2', C1: '=B1+A1', D1: '=SUM(A1:C1)' });
  assert.equal(val(s, 'D1'), 10 + 20 + 30);
  s.set('A1', '1');
  assert.deepEqual(['B1', 'C1', 'D1'].map((k) => val(s, k)), [2, 3, 6]);
  s.set('B1', '');
  assert.equal(val(s, 'C1'), 1, 'blank cells count as 0');
});

test('incremental recalculation evaluates each affected cell exactly once', () => {
  // Diamond: A1 -> B1, C1 -> D1. Plus an unrelated chain that must not be recomputed.
  const cells = { A1: '1', B1: '=A1+1', C1: '=A1*2', D1: '=B1+C1' };
  for (let r = 1; r <= 50; r++) cells[`Z${r}`] = r === 1 ? '5' : `=Z${r - 1}+1`;
  const s = sheetWith(cells);
  s.evaluations = 0;
  s.set('A1', '10');
  assert.equal(s.evaluations, 4, 'A1, B1, C1, D1 once each; the Z chain is untouched');
  assert.equal(val(s, 'D1'), 31);
  s.evaluations = 0;
  s.set('Z1', '0');
  assert.equal(s.evaluations, 50);
  assert.equal(val(s, 'Z50'), 49);
});

test('long dependency chains recalculate in order', () => {
  const cells = { A1: '1' };
  for (let r = 2; r <= 100; r++) cells[`A${r}`] = `=A${r - 1}*1+1`;
  const s = sheetWith(cells);
  assert.equal(val(s, 'A100'), 100);
});

test('circular references are detected and recover when broken', () => {
  const s = sheetWith({ A1: '=B1+1', B1: '=C1+1', C1: '=A1+1', D1: '=A1*2', E1: '5' });
  for (const k of ['A1', 'B1', 'C1', 'D1']) assert.equal(val(s, k), '#CIRC!', k);
  assert.equal(val(s, 'E1'), 5, 'unrelated cells are fine');
  s.set('C1', '100'); // break the cycle
  assert.deepEqual(['C1', 'B1', 'A1', 'D1'].map((k) => val(s, k)), [100, 101, 102, 204]);
  s.set('A1', '=A1');
  assert.equal(val(s, 'A1'), '#CIRC!', 'self reference');
});

test('copy-paste shifts relative references and keeps absolute ones', () => {
  assert.equal(shiftFormula('A1+$B$1+C$1+$D1', 1, 2), 'B3+$B$1+D$1+$D3');
  assert.equal(shiftFormula('SUM(A1:A3)*"A1"', 0, 1), 'SUM(A2:A4)*"A1"', 'strings are untouched');
  assert.equal(shiftFormula('A1', -1, 0), '#REF!');
  const s = sheetWith({ A1: '2', B1: '3', C1: '=A1*B1', A2: '4', B2: '5' });
  s.set('C2', s.shiftedRaw('C1', 'C2'));
  assert.equal(s.raw('C2'), '=A2*B2');
  assert.equal(val(s, 'C2'), 20);
  s.set('A3', s.shiftedRaw('C1', 'A1')); // shifting two columns left falls off the sheet
  assert.equal(s.raw('A3'), '=#REF!*#REF!');
  assert.equal(val(s, 'A3'), '#REF!');
});

test('undo and redo restore previous contents as a group', () => {
  const s = sheetWith({ A1: '1' });
  s.set('A1', '2');
  s.setMany([['B1', '=A1*10'], ['C1', 'x']]);
  assert.equal(val(s, 'B1'), 20);
  assert.ok(s.undo());
  assert.equal(s.raw('B1'), '');
  assert.equal(s.raw('C1'), '');
  assert.ok(s.undo());
  assert.equal(val(s, 'A1'), 1);
  assert.ok(s.redo());
  assert.equal(val(s, 'A1'), 2);
  assert.ok(s.redo());
  assert.equal(val(s, 'B1'), 20);
  assert.equal(s.redo(), false);
});

test('CSV export quotes values that need it', () => {
  const s = sheetWith({ A1: 'name', B1: 'note', A2: 'Ada', B2: 'says "hi", ok', C3: '=1+1' });
  assert.equal(s.toCSV(), 'name,note,\nAda,"says ""hi"", ok",\n,,2');
});

test('serialize/load round trip and change notifications', () => {
  const a = sheetWith({ A1: '3', A2: '=A1^2' });
  const b = new Sheet();
  let notified = [];
  b.onChange((keys) => { notified = keys; });
  b.load(a.serialize());
  assert.equal(val(b, 'A2'), 9);
  assert.deepEqual(notified.sort(), ['A1', 'A2']);
});

test('parser rejects malformed formulas', () => {
  for (const f of ['1+', '(1', 'SUM(1,,2)', '"open', 'A1:', '1 2', '@']) {
    assert.throws(() => parseFormula(f), undefined, f);
  }
});
