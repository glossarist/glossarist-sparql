# glossarist-sparql

Roll-our-own SPARQL engine for glossarist data — pure TypeScript, zero dependencies, runs in Workers / Node / browsers.

- **Quadstore** — dictionary-encoded, SPO/POS/OSP indexes
- **JSON-LD reader** — losslessly parses glossarist-js's deterministic compact JSON-LD projection back to quads
- **SPARQL subset v0** — SELECT/ASK/CONSTRUCT/DESCRIBE (simple: the symmetric closure of each described term over the single default graph — no dataset descriptions), BGP, OPTIONAL, UNION, VALUES, MINUS, EXISTS/NOT EXISTS, FILTER (=, <=, >=, regex, str, lang, datatype, bound), subqueries, BIND, `(expr AS ?var)` projections, aggregates (COUNT/SUM/MIN/MAX/AVG/SAMPLE/GROUP_CONCAT) with GROUP BY and HAVING, ORDER BY/LIMIT/OFFSET, property paths per the SPARQL 1.1 Path grammar (alternatives `p|q`, inverse `^p`, zero-or-more `p*`, one-or-more `p+`, zero-or-one `p?` — arbitrary compositions, ALP cycle protection). Known-unsupported features fail with explicit errors naming the feature: `FROM`/`FROM NAMED` and `GRAPH` (single-graph store — multi-graph redesign tracked), `SERVICE`, sequence paths (`p/q`), negated paths (`!elt`).
- **Tests** — real VIM fixtures + curated W3C SPARQL 1.1 test-suite subset

No third-party engine anywhere — same philosophy as glossarist-js's quad-direct JSON-LD writer.
