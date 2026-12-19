# glossarist-sparql

Roll-our-own SPARQL engine for glossarist data — pure TypeScript, zero dependencies, runs in Workers / Node / browsers.
> **Documentation:** <https://www.glossarist.org/docs/software/glossarist-sparql> — part of the [Glossarist suite](https://www.glossarist.org/docs/software/) (8 products, one concept model).


- **Quadstore** — dictionary-encoded, SPO/POS/OSP indexes
- **JSON-LD reader** — losslessly parses glossarist-js's deterministic compact JSON-LD projection back to quads
- **SPARQL subset** — SELECT/ASK/CONSTRUCT/DESCRIBE (DESCRIBE: symmetric closure over the queried scope), BGPs, OPTIONAL, UNION, FILTER, VALUES, BIND, MINUS, sub-SELECT, property paths, ORDER BY/LIMIT/OFFSET, aggregates (GROUP BY/HAVING), and **named graphs**: GRAPH patterns and FROM / FROM NAMED dataset selection over a multi-graph store. Without a dataset clause the default view is the union of all named graphs (documented deviation from strict SPARQL 1.1 default-graph semantics).
- **Tests** — real VIM fixtures + curated W3C SPARQL 1.1 test-suite subset; mutation testing over the parser and evaluator with StrykerJS ([docs/mutation-testing.md](docs/mutation-testing.md) — 69.22% total / 77.40% covered, 2026-12-19)

No third-party engine anywhere — same philosophy as glossarist-js's quad-direct JSON-LD writer.
