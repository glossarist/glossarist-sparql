// Known-unsupported SPARQL features fail with EXPLICIT errors naming the
// feature and the reason, instead of generic parse errors ("expected "{", got
// FROM") — or worse, silent acceptance (a DESCRIBE dataset clause used to be
// dropped on the floor). Mirrors the honest sequence-path rejection. The store
// is single-graph, so FROM/FROM NAMED and GRAPH point at the tracked
// multi-graph redesign; SERVICE and negated paths (!elt) say "not supported".
// Supported features that look adjacent (MINUS, sub-SELECT) are asserted to
// still parse.
import { describe, expect, it } from "vitest";
import { parseQuery, SparqlSyntaxError } from "../src/sparql-parser.js";

const G = "https://example.org/g";
const FROM_MSG = "FROM/FROM NAMED not supported: single-graph store (multi-graph redesign tracked)";
const GRAPH_MSG = "GRAPH not supported: single-graph store (multi-graph redesign tracked)";

describe("unsupported FROM / FROM NAMED (dataset clauses)", () => {
  const cases: [string, string][] = [
    [`SELECT * FROM <${G}> WHERE { ?s ?p ?o }`, FROM_MSG],
    [`SELECT * FROM NAMED <${G}> WHERE { ?s ?p ?o }`, FROM_MSG],
    [`ASK FROM <${G}> { ?s ?p ?o }`, FROM_MSG],
    [`CONSTRUCT { ?s ?p ?o } FROM <${G}> WHERE { ?s ?p ?o }`, FROM_MSG],
    [`DESCRIBE <https://example.org/x> FROM <${G}>`, FROM_MSG],
    [`DESCRIBE * FROM <${G}> WHERE { ?s ?p ?o }`, FROM_MSG],
    [`SELECT * WHERE { { SELECT * FROM <${G}> WHERE { ?s ?p ?o } } }`, FROM_MSG],
    // keywords are case-insensitive per the spec
    [`SELECT * from <${G}> WHERE { ?s ?p ?o }`, FROM_MSG],
  ];
  for (const [query, msg] of cases) {
    it(`${query} -> "${msg}"`, () => {
      expect(() => parseQuery(query)).toThrow(SparqlSyntaxError);
      expect(() => parseQuery(query)).toThrow(msg);
    });
  }
});

describe("unsupported GRAPH (named-graph pattern)", () => {
  const cases: [string, string][] = [
    [`SELECT * WHERE { GRAPH ?g { ?s ?p ?o } }`, GRAPH_MSG],
    [`SELECT * WHERE { GRAPH <${G}> { ?s ?p ?o } }`, GRAPH_MSG],
    [`ASK { GRAPH ?g { ?s ?p ?o } }`, GRAPH_MSG],
    // keywords are case-insensitive per the spec
    [`SELECT * WHERE { graph ?g { ?s ?p ?o } }`, GRAPH_MSG],
  ];
  for (const [query, msg] of cases) {
    it(`${query} -> "${msg}"`, () => {
      expect(() => parseQuery(query)).toThrow(SparqlSyntaxError);
      expect(() => parseQuery(query)).toThrow(msg);
    });
  }
});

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
