// Named-graph semantics: GRAPH scoping (bound IRI and ?g enumeration), FROM /
// FROM NAMED dataset selection over a union-default store, ceiling still
// applies inside GRAPH, and named-graph insertion through the JSON-LD reader.
import { describe, expect, it } from "vitest";
import { QuadStore } from "../src/store.js";
import { iri, literal } from "../src/terms.js";
import { parseQuery } from "../src/sparql-parser.js";
import { evaluate, SparqlCostError } from "../src/sparql-evaluator.js";
import { readJsonldIntoStore } from "../src/jsonld-reader.js";

const G1 = "https://example.org/g1";
const G2 = "https://example.org/g2";
const type = iri("http://www.w3.org/1999/02/22-rdf-syntax-ns#type");
const label = iri("http://www.w3.org/2004/02/22-rdf-syntax-ns#prefLabel");

function storeWithGraphs(): QuadStore {
  const st = new QuadStore();
  const doc = {
    "@context": { skos: "http://www.w3.org/2004/02/skos/core#" },
    "@graph": [
      { "@id": "https://example.org/thing1", "skos:prefLabel": "in g1" },
      { "@id": "https://example.org/thing2", "skos:prefLabel": "in g2" },
    ],
  };
  // One document per graph: the reader stamps the graph on every quad.
  readJsonldIntoStore(
    { "@context": doc["@context"], "@graph": [doc["@graph"][0]] } as never,
    st,
    iri(G1),
  );
  readJsonldIntoStore(
    { "@context": doc["@context"], "@graph": [doc["@graph"][1]] } as never,
    st,
    iri(G2),
  );
  return st;
}

describe("store: named graphs", () => {
  it("inserts with a graph and matches it bound", () => {
    const st = new QuadStore();
    const g = iri(G1);
    expect(st.insert({ s: iri("https://example.org/a"), p: label, o: literal("x"), g })).toBe(true);
    expect(st.match(undefined, label, undefined, g)).toHaveLength(1);
    expect(st.match(undefined, label, undefined, iri(G2))).toHaveLength(0);
  });

  it("without a graph the default view is the union of all graphs", () => {
    const st = storeWithGraphs();
    expect(st.match()).toHaveLength(2);
    expect(st.graphs().map((t) => t.value)).toEqual([G1, G2]);
  });

  it("keeps the same triple in two graphs as two quads", () => {
    const st = new QuadStore();
    const g1 = iri(G1), g2 = iri(G2);
    const q = { s: iri("https://example.org/a"), p: label, o: literal("same") };
    expect(st.insert({ ...q, g: g1 })).toBe(true);
    expect(st.insert({ ...q, g: g2 })).toBe(true);
    expect(st.match()).toHaveLength(2);
  });

  it("round-trips a named graph through the JSON-LD reader", () => {
    const st = storeWithGraphs();
    const quads = st.match(undefined, undefined, undefined, iri(G2));
    expect(quads).toHaveLength(1);
    expect(quads[0].g && quads[0].g.value).toBe(G2);
  });
});

describe("parser: dataset clauses and GRAPH", () => {
  it("parses FROM and FROM NAMED into the dataset", () => {
    const q = parseQuery(`SELECT * FROM <${G1}> FROM NAMED <${G2}> WHERE { ?s ?p ?o }`);
    expect(q.dataset).toEqual({ default: [iri(G1)], named: [iri(G2)] });
  });

  it("parses GRAPH with a bound IRI and with a variable", () => {
    const bound = parseQuery(`SELECT * WHERE { GRAPH <${G1}> { ?s ?p ?o } }`);
    expect(bound.where!.some((el: { type: string }) => el.type === "graph")).toBe(true);
    const variable = parseQuery(`SELECT * WHERE { GRAPH ?g { ?s ?p ?o } }`);
    expect(variable.where!.some((el: { type: string }) => el.type === "graph")).toBe(true);
  });

  it("still rejects SERVICE", () => {
    expect(() => parseQuery(`SELECT * WHERE { SERVICE <https://example.org/s> { ?s ?p ?o } }`)).toThrow("SERVICE not supported");
  });
});

describe("evaluator: graph scoping", () => {
  it("GRAPH <g> restricts the group to that graph", () => {
    const st = storeWithGraphs();
    const q = parseQuery(`SELECT ?s WHERE { GRAPH <${G1}> { ?s ?p ?o } }`);
    const r = evaluate(st, q as never) as { bindings: Record<string, unknown>[] };
    expect(r.bindings).toHaveLength(1);
    expect(JSON.stringify(r.bindings[0])).toContain("thing1");
  });

  it("GRAPH ?g binds the graph IRI per solution", () => {
    const st = storeWithGraphs();
    const q = parseQuery(`SELECT ?g ?s WHERE { GRAPH ?g { ?s ?p ?o } }`);
    const r = evaluate(st, q as never) as { bindings: Record<string, unknown>[] };
    const graphs = r.bindings.map((b) => (b.g as { value: string }).value).sort();
    expect(graphs).toEqual([G1, G2]);
  });

  it("without GRAPH the default view is the union", () => {
    const st = storeWithGraphs();
    const q = parseQuery(`SELECT ?s WHERE { ?s ?p ?o }`);
    const r = evaluate(st, q as never) as { bindings: unknown[] };
    expect(r.bindings).toHaveLength(2);
  });

  it("FROM restricts the default view to the listed graphs", () => {
    const st = storeWithGraphs();
    const q = parseQuery(`SELECT ?s FROM <${G2}> WHERE { ?s ?p ?o }`);
    const r = evaluate(st, q as never) as { bindings: Record<string, unknown>[] };
    expect(r.bindings).toHaveLength(1);
    expect(JSON.stringify(r.bindings[0])).toContain("thing2");
  });

  it("FROM NAMED scopes GRAPH ?g", () => {
    const st = storeWithGraphs();
    const q = parseQuery(`SELECT ?g ?s FROM NAMED <${G1}> WHERE { GRAPH ?g { ?s ?p ?o } }`);
    const r = evaluate(st, q as never) as { bindings: Record<string, unknown>[] };
    expect(r.bindings).toHaveLength(1);
    expect((r.bindings[0].g as { value: string }).value).toBe(G1);
  });

  it("the solution ceiling still applies inside GRAPH", () => {
    const st = new QuadStore();
    for (let i = 0; i < 50; i++) {
      st.insert({ s: iri(`https://example.org/s${i}`), p: label, o: literal(String(i)), g: iri(G1) });
    }
    const q = parseQuery(`SELECT * WHERE { GRAPH ?g { ?s ?p ?o } }`);
    expect(() => evaluate(st, q as never, { maxSolutions: 10 })).toThrow(SparqlCostError);
  });

  it("CONSTRUCT and DESCRIBE respect FROM", () => {
    const st = storeWithGraphs();
    const construct = parseQuery(`CONSTRUCT { ?s ?p ?o } FROM <${G2}> WHERE { ?s ?p ?o }`);
    const rc = evaluate(st, construct as never) as { quads: unknown[] };
    expect(rc.quads).toHaveLength(1);
    const describe = parseQuery(`DESCRIBE ?s FROM <${G1}> WHERE { ?s ?p ?o }`);
    const rd = evaluate(st, describe as never) as { quads: unknown[] };
    expect(rd.quads.length).toBeGreaterThan(0);
  });

  it("DESCRIBE's closure is scoped by FROM, not just its WHERE clause", () => {
    const st = new QuadStore();
    const shared = iri("https://example.org/shared");
    st.insert({ s: shared, p: label, o: literal("in g1"), g: iri(G1) });
    st.insert({ s: shared, p: label, o: literal("in g2"), g: iri(G2) });
    const scoped = evaluate(st, parseQuery(`DESCRIBE <https://example.org/shared> FROM <${G1}>`) as never) as { quads: { o: { value: string } }[] };
    expect(scoped.quads.map((q) => q.o.value)).toEqual(["in g1"]);
    const unscoped = evaluate(st, parseQuery(`DESCRIBE <https://example.org/shared>`) as never) as { quads: unknown[] };
    expect(unscoped.quads).toHaveLength(2);
  });

  it("DESCRIBE with FROM NAMED alone describes nothing (empty default graph)", () => {
    const st = storeWithGraphs();
    const rd = evaluate(st, parseQuery(`DESCRIBE ?s FROM NAMED <${G1}> WHERE { ?s ?p ?o }`) as never) as { quads: unknown[] };
    expect(rd.quads).toHaveLength(0);
  });
});
