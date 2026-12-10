// Known-unsupported SPARQL features fail with EXPLICIT errors naming the
// feature and the reason (SERVICE, negated paths). FROM / FROM NAMED / GRAPH
// are SUPPORTED since the multi-graph store — their semantics live in
// test/multigraph.test.ts. Supported features that look adjacent (MINUS,
// sub-SELECT) are asserted to still parse.
import { describe, expect, it } from "vitest";
import { parseQuery, SparqlSyntaxError } from "../src/sparql-parser.js";

const G = "https://example.org/g";

describe("unsupported SERVICE (federated query)", () => {
  const cases: [string, string][] = [
    [`SELECT * WHERE { SERVICE <https://example.org/sparql> { ?s ?p ?o } }`, "SERVICE not supported"],
    [`SELECT * WHERE { SERVICE SILENT <https://example.org/sparql> { ?s ?p ?o } }`, "SERVICE not supported"],
    // keywords are case-insensitive per the spec
    [`SELECT * WHERE { service <https://example.org/sparql> { ?s ?p ?o } }`, "SERVICE not supported"],
  ];
  for (const [query, msg] of cases) {
    it(`${query} -> "${msg}"`, () => {
      expect(() => parseQuery(query)).toThrow(SparqlSyntaxError);
      expect(() => parseQuery(query)).toThrow(msg);
    });
  }
});

describe("unsupported negated property paths (!elt)", () => {
  const cases: [string, string][] = [
    [`SELECT * WHERE { ?s !<${G}/p> ?o }`, "negated property paths (!elt) are not supported"],
    [`SELECT * WHERE { ?s (!<${G}/p>|<${G}/q>) ?o }`, "negated property paths (!elt) are not supported"],
  ];
  for (const [query, msg] of cases) {
    it(`${query} -> "${msg}"`, () => {
      expect(() => parseQuery(query)).toThrow(SparqlSyntaxError);
      expect(() => parseQuery(query)).toThrow(msg);
    });
  }
});

describe("adjacent supported features still parse", () => {
  it("MINUS is supported", () => {
    expect(() => parseQuery("SELECT * WHERE { ?s ?p ?o MINUS { ?s ?p ?o } }")).not.toThrow();
  });
  it("sub-SELECT is supported", () => {
    expect(() => parseQuery("SELECT * WHERE { { SELECT ?s WHERE { ?s ?p ?o } } }")).not.toThrow();
  });
  it("sequence paths keep their explicit message", () => {
    expect(() => parseQuery(`SELECT * WHERE { ?s <${G}/p>/<${G}/q> ?o }`)).toThrow("sequence paths (p/q) are not supported");
  });
  it("FROM-free SELECT is untouched", () => {
    expect(() => parseQuery("SELECT * WHERE { ?s ?p ?o }")).not.toThrow();
  });
});
