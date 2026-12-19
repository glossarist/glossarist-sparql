# Mutation testing the SPARQL engine

`glossarist-sparql` runs [StrykerJS](https://stryker-mutator.io) (core + vitest runner,
v10.2.0) over the two engine cores — the **parser** (`src/sparql-parser.ts`) and the
**evaluator** (`src/sparql-evaluator.ts`) — to back the published 26-item read-surface
coverage claim with a mutation score (issue #37).

## Reproduce

```sh
npm install
npm run mutation          # stryker run — reads stryker.config.json
```

The config is `stryker.config.json`:

- `mutate`: `src/sparql-parser.ts`, `src/sparql-evaluator.ts`
- `testRunner`: `vitest` (per-test coverage analysis; only covering tests run per mutant)
- `reporters`: `clear-text` + `json` → `reports/mutation/mutation.json`
- `incremental`: results cached in `reports/mutation/stryker-incremental.json` so a
  re-run after a test or source change only re-tests affected mutants
- `thresholds`: high 80 / low 60 / break 0 (`break` is 0 because the score is reported,
  not gated — the suite stays fast and the triage is manual)

A clean full run takes roughly 8 minutes on a modern laptop; the first run before the
triage fixes below took 23 minutes (many parser mutants timed out at 20 s).

## Latest measured score — 2026-12-19

| File | Mutants | Killed | Timeout | Survived | No coverage | Score (total) | Score (covered) |
|---|---:|---:|---:|---:|---:|---:|---:|
| `sparql-parser.ts` | 1782 | 1198 | 78 | 309 | 197 | **71.60%** | 80.50% |
| `sparql-evaluator.ts` | 1464 | 971 | 0 | 347 | 146 | **66.33%** | 73.67% |
| **All files** | **3246** | **2169** | **78** | **656** | **343** | **69.22%** | **77.40%** |

- **Score (total)** = (killed + timeout) / all mutants.
- **Score (covered)** = (killed + timeout) / (all mutants − no-coverage mutants). The
  no-coverage column is the actionable number for writing new tests: those mutants sit
  on lines no test reaches at all.
- `reports/mutation/` is gitignored; this table is the published record.

## What the mutation run found — and what was added

The first run scored **parser 63.46% / evaluator 63.32%** (total). Triaging the
survivors exposed real untested behaviour, fixed in `sparql-parser.ts` with locking
tests in `test/mutation-triage.test.ts`:

| Gap the survivors exposed | Change | Tests |
|---|---|---|
| Keyword tokenizing was case-sensitive (`select`, `filter`, `from`, `bind` failed); spec says keywords are case-insensitive | tokenizer normalizes keyword tokens to uppercase (the `a` predicate shorthand stays lowercase) | lowercase `select`/`where`/`filter`/`order by`/`limit`, `from`/`from named`/`optional`/`union`/`minus`/`bind`/`values`, `ask`/`construct`/`describe` |
| `<` always lexed as an IRIREF, so `FILTER(?x < 10)` failed; the `<=` branch was unreachable | `<` scans an IRIREF only when a `>` closes it before whitespace, else emits the `<` operator; `<=` precedes it | tokenizer `<`/`<=`, `<` evaluation, `<=` evaluation, IRI right-hand side |
| Boolean literals only matched lowercase; `TRUE`/`FALSE` failed in patterns | boolean literal check is case-insensitive and canonical whitespace is preserved (`"true"`/`"false"`) | `true`/`false`/`TRUE`/`FALSE` pattern matches |
| `VALUES … UNDEF` compared a `punct` token for a keyword token — never matched | compare the keyword token | `VALUES ?x { "a" UNDEF }` |
| `"5"^^<IRI>` skipped the closing `>` (off-by-one) and `^^xsd:decimal` lost its first character and prefix | datatype-tag lexing fixed; prefixed datatype names resolve through the declared prefixes | typed numeric comparison with `^^xsd:decimal` and `^^<…>`; SUM promotion for decimal/float/double |
| Typed numeric comparisons used only a subset of the four XSD numeric datatypes in tests | — | integer/decimal/float/double comparison order; SUM `xsd:decimal`/`xsd:float`/`xsd:double` promotion |

After these fixes and 18 new triage tests the score moved to the table above
(parser 71.60% total / 80.50% covered).

## Survivor triage

A mutant is **triaged** when its survival is understood; it is one of:

1. **Equivalent / no-op** — the mutation cannot change observable behaviour. The
   largest clusters are `ConditionalExpression` (307 survivors) and `LogicalOperator`
   (71): patterns like `a && b` → `a || b` where `a` implies `b`, nullish fallbacks
   whose left side is always non-null at that point, and duplicate guards in the
   recursive-descent parser. These are not scheduled for tests.
2. **Error-message / defensive text** — `StringLiteral` survivors (106) are mostly
   thrown-message text and `expected "…"` tokens in branches no test asserts on.
   Covered error paths are asserted by message; the remaining ones are the malformed-
   input corners (below).
3. **Unreached defensive / malformed-input paths** — the `NoCoverage` mutants (343:
   parser 197, evaluator 146) and some survivors sit on error branches and
   rarely-taken combinations (e.g. malformed numeric signs in the scanner, a few
   aggregate edge cases). These are the follow-up queue; none is on the 26-item
   read-surface happy path, which is covered by the killed set.

Open gaps are tracked in the repo's issue tracker against #37; re-running
`npm run mutation` after adding tests updates the scores incrementally.
