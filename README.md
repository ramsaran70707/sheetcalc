# SheetCalc

A spreadsheet that runs in the browser, written in **strict TypeScript** with no runtime dependencies. It has its own formula language and parser, a **dependency graph** that recalculates only the cells affected by an edit (in topological order), **circular-reference detection**, copy/paste that adjusts relative references, and undo/redo.

![SheetCalc screenshot](docs/screenshot.png)

## Features

- **Formulas**: `=SUM(D2:D6)*(1+G3)`, `=IF(G5>100, "yes", "no")`, `=ROUND(B2*C2, 2) & " USD"`
  - Operators: `+ - * / ^ &`, comparisons `= <> < > <= >=`, unary minus, postfix `%`
  - References: `A1`, ranges `A1:C10`, absolute and mixed references `$A$1`, `A$1`, `$A1`
  - 29 functions: `SUM AVERAGE MIN MAX COUNT COUNTA MEDIAN PRODUCT IF IFERROR AND OR NOT ROUND FLOOR CEILING ABS SQRT POWER MOD CONCAT LEN UPPER LOWER TRIM LEFT RIGHT PI NA`
  - Excel-style errors that propagate through dependents: `#DIV/0!`, `#VALUE!`, `#NAME?`, `#REF!`, `#NUM!`, `#N/A`, `#CIRC!`
- **Incremental recalculation**: only the edited cells and their transitive dependents are recomputed, each exactly once
- **Cycle detection**: every cell on, or fed by, a cycle shows `#CIRC!`, and the cells recover automatically when the cycle is broken
- **Editing like a real spreadsheet**: arrow keys and Tab/Enter navigation, typing to replace a cell, `F2` or double-click to edit, Shift-click or drag to select ranges, and Delete to clear
- **Clipboard**: copy, cut and paste within the sheet (relative references shift, cut moves them unchanged), and tab-separated paste from Excel or Google Sheets
- **Undo/redo** (`Ctrl+Z` / `Ctrl+Y`), with multi-cell edits grouped into one step
- Status bar with **Sum / Average / Count** of the selection, **CSV export**, and autosave in the browser

## Run it

```bash
npm install
npm start          # compiles TypeScript and serves on http://localhost:5173
```

The CI workflow also builds and deploys it to **GitHub Pages**. Enable it once under **Settings → Pages → Source: GitHub Actions**.

## How it works

```
"=SUM(A1:A3)*2"  ──tokenize──►  tokens  ──Pratt parser──►  AST
                                                          │
             references(AST) ──► dependency edges ◄───────┘
                                                          │
edit A1 ──► affected = {A1} ∪ transitive dependents ──► Kahn's topological sort ──► evaluate in order
                                                     └─► cells left unsorted = cycle ──► #CIRC!
```

- **Parsing** (`formula.ts`): a Pratt parser with binding powers for comparison < `&` < `+ -` < `* /` < `^` (right-associative) < unary minus < postfix `%`, matching Excel, so `-2^2 = 4` and `2^3^2 = 512`.
- **Dependency graph** (`sheet.ts`): each cell stores the cells it reads, and the sheet keeps the reverse edges (who reads me). An edit collects the affected subgraph, then **Kahn's algorithm** orders it so every cell is evaluated after its inputs. Anything Kahn can't schedule is part of a cycle, which gives cycle detection for free.
- **Lazy `IF` / `IFERROR`**: only the taken branch is evaluated, so `=IF(TRUE, 1, 1/0)` is `1`.
- **Copy/paste**: references are rewritten on the token stream, so text inside string literals is never touched. References pushed off the sheet become `#REF!`.

## Tests

```bash
npm test
```

There are 15 test groups (over 100 assertions):
- Operator precedence and associativity, and literal parsing (percentages, scientific notation, booleans)
- Every function, error propagation with exact codes, and lazy `IF`
- **Incremental recalculation**: after editing the top of a diamond-shaped dependency, exactly 4 cells are re-evaluated, and an unrelated 50-cell chain is never touched
- Long chains, **cycle detection and recovery**, and self-references
- Copy/paste reference shifting (relative, absolute, mixed, strings, falling off the sheet), grouped undo/redo, CSV quoting, save/load round trips, and malformed formulas

## Project layout

```
src/
├── address.ts   # A1 notation, column names (A … Z, AA … ZZ, AAA …)
├── formula.ts   # tokenizer, Pratt parser, reference extraction, formula shifting
├── sheet.ts     # cells, evaluation, dependency graph, undo/redo, CSV
└── app.ts       # browser UI
```

## License

MIT
