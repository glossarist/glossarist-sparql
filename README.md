# glossarist-sparql

Roll-our-own SPARQL engine for glossarist data — pure TypeScript, zero dependencies, runs in Workers / Node / browsers.

- **Quadstore** — dictionary-encoded, SPO/POS/OSP indexes
- **JSON-LD reader** — losslessly parses glossarist-js's deterministic compact JSON-LD projection back to quads
- **SPARQL subset v0** — SELECT/ASK/CONSTRUCT, BGP, OPTIONAL, UNION, VALUES, MINUS, EXISTS/NOT EXISTS, FILTER (=, <=, >=, regex, str, lang, datatype, bound), subqueries, BIND, `(expr AS ?var)` projections, aggregates (COUNT/SUM/MIN/MAX/AVG/SAMPLE/GROUP_CONCAT) with GROUP BY and HAVING, ORDER BY/LIMIT/OFFSET, property paths (alternatives `p|q`, zero-or-more `p*` with cycle protection)
- **Tests** — real VIM fixtures + curated W3C SPARQL 1.1 test-suite subset

No third-party engine anywhere — same philosophy as glossarist-js's quad-direct JSON-LD writer.
