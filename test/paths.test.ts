// Property paths: AlternativePath (p1|p2) and ZeroOrMorePath (p*) with
// ALP cycle protection, per SPARQL 1.1 §9 and §18.4. Zero-length paths
// include the endpoint itself; * never introduces duplicates per §9.4.
import { describe, expect, it } from "vitest";
import { QuadStore } from "../src/store.js";
import { iri, literal, type Term } from "../src/terms.js";
import { parseQuery } from "../src/sparql-parser.js";
import { evaluate } from "../src/sparql-evaluator.js";

const BROADER = "http://www.w3.org/2004/02/skos/core#broader";
const SCHEME = "https://example.org/vocab/scheme";
const C = "https://example.org/vocab/concept/";

/** Tree: scheme ← 1..10 ← 11..100, a 3-step chain ch3→ch2→ch1→scheme,
 * plus a cycle d1→d2→d1 and a self-loop s→s. */
function makeStore(): QuadStore {
  const store = new QuadStore();
  const insert = (s: Term, p: string, o: Term) => store.insert({ s, p: iri(p), o });
  const concept = (n: number) => iri(`${C}${n}`);
  for (let i = 1; i <= 100; i++) {
    insert(concept(i), BROADER, i <= 10 ? iri(SCHEME) : concept(Math.floor(i / 10)));
  }
  insert(iri(`${C}ch1`), BROADER, iri(SCHEME));
  insert(iri(`${C}ch2`), BROADER, iri(`${C}ch1`));
  insert(iri(`${C}ch3`), BROADER, iri(`${C}ch2`));
  // cycle: d1 ↔ d2 (each points at the other), self-loop s → s
  const d1 = iri(`${C}d1`), d2 = iri(`${C}d2`), s = iri(`${C}s`);
  insert(d1, BROADER, d2);
  insert(d2, BROADER, d1);
  insert(s, BROADER, s);
  return store;
}

function run(store: QuadStore, query: string): { vars: string[]; bindings: Record<string, Term>[] } {
  return evaluate(store, parseQuery(query) as never) as never;
}

describe("SPARQL property paths: AlternativePath (|)", () => {
  const store = makeStore();

  it("matches either predicate (spec §9.2 example shape)", () => {
    const st = new QuadStore();
    st.insert({ s: iri("http://example.org/book"), p: iri("http://purl.org/dc/elements/1.1/title"), o: literal("SPARQL Tutorial") });
    st.insert({ s: iri("http://example.org/book"), p: iri("http://www.w3.org/2000/01/rdf-schema#label"), o: literal("Tutorial") });
    const r = run(st, `
      PREFIX dc: <http://purl.org/dc/elements/1.1/>
      PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>
      PREFIX ex: <http://example.org/>
      SELECT ?display WHERE { ex:book dc:title|rdfs:label ?display }`);
    const values = r.bindings.map((b) => (b.display as { value: string }).value).sort();
    expect(values).toEqual(["SPARQL Tutorial", "Tutorial"]);
  });

  it("chains more than two alternatives", () => {
    const r = run(store, `
      SELECT ?v WHERE { <${C}1> <${BROADER}>|<http://example.org/other>|<http://example.org/another> ?v }`);
    expect(r.bindings).toHaveLength(1); // only skos:broader exists from c1
    expect((r.bindings[0].v as { value: string }).value).toBe(SCHEME);
  });
});

describe("SPARQL property paths: ZeroOrMorePath (*)", () => {
  const store = makeStore();

  it("zero-length includes the subject itself (bound subject, var object)", () => {
    const r = run(store, `SELECT ?top WHERE { <${C}5> <${BROADER}>* ?top }`);
    const values = r.bindings.map((b) => (b.top as { value: string }).value).sort();
    expect(values).toEqual([C + "5", SCHEME]); // self + scheme, no duplicates (§9.4)
  });

  it("walks a multi-level chain with cycle protection", () => {
    const r = run(store, `SELECT ?top WHERE { <${C}ch3> <${BROADER}>* ?top }`);
    const values = r.bindings.map((b) => (b.top as { value: string }).value).sort();
    expect(values).toEqual([C + "ch1", C + "ch2", C + "ch3", SCHEME]); // ch3 → ch2 → ch1 → scheme
  });

  it("terminates on a two-node cycle", () => {
    const r = run(store, `SELECT ?n WHERE { <${C}d1> <${BROADER}>* ?n }`);
    const values = r.bindings.map((b) => (b.n as { value: string }).value).sort();
    expect(values).toEqual([C + "d1", C + "d2"]); // visited-set stops the d1↔d2 loop
  });

  it("terminates on a self-loop", () => {
    const r = run(store, `SELECT ?n WHERE { <${C}s> <${BROADER}>* ?n }`);
    expect(r.bindings).toHaveLength(1);
    expect((r.bindings[0].n as { value: string }).value).toBe(`${C}s`);
  });

  it("reverse reachability with a bound object (var subject, term object)", () => {
    const r = run(store, `SELECT ?c WHERE { ?c <${BROADER}>* <${SCHEME}> }`);
    // concepts 1..100 + ch1..ch3 reach the scheme; d1/d2/s do not; the scheme
    // reaches itself by the zero-length step
    expect(r.bindings).toHaveLength(104);
    const ids = r.bindings.map((b) => (b.c as { value: string }).value);
    expect(ids).toContain(C + "100");
    expect(ids).not.toContain(C + "d1");
  });

  it("both endpoints bound is an existence test", () => {
    const yes = run(store, `ASK WHERE { <${C}ch3> <${BROADER}>* <${SCHEME}> }`);
    expect(yes).toBe(true);
    const self = run(store, `ASK WHERE { <${C}ch3> <${BROADER}>* <${C}ch3> }`);
    expect(self).toBe(true); // zero-length path
    const no = run(store, `ASK WHERE { <${C}d1> <${BROADER}>* <${SCHEME}> }`);
    expect(no).toBe(false);
  });

  it("var-var enumerates node pairs (distinct nodes, no duplicate rows)", () => {
    const st = new QuadStore();
    st.insert({ s: iri("ex:a"), p: iri("http://p"), o: iri("ex:b") });
    st.insert({ s: iri("ex:b"), p: iri("http://p"), o: iri("ex:c") });
    const r = run(st, `SELECT ?x ?y WHERE { ?x <http://p>* ?y }`);
    const pairs = r.bindings.map((b) => `${(b.x as { value: string }).value}->${(b.y as { value: string }).value}`).sort();
    expect(pairs).toEqual(["ex:a->ex:a", "ex:a->ex:b", "ex:a->ex:c", "ex:b->ex:b", "ex:b->ex:c", "ex:c->ex:c"]);
  });

  it("composes with grouping: COUNT over a transitive closure", () => {
    const r = run(store, `SELECT (COUNT(*) AS ?n) WHERE { ?c <${BROADER}>* ?top . FILTER (str(?top) = "${SCHEME}") }`);
    // concepts 1..100 + ch1..ch3 + the scheme itself (zero-length step)
    expect(Number((r.bindings[0].n as { value: string }).value)).toBe(104);
  });

  it("* after the keyword a works (rdf:type*)", () => {
    const st = new QuadStore();
    st.insert({ s: iri("http://example.org/x"), p: iri("http://www.w3.org/1999/02/22-rdf-syntax-ns#type"), o: iri("http://example.org/T") });
    const r = run(st, `SELECT ?t WHERE { <http://example.org/x> a* ?t }`);
    expect(r.bindings.map((b) => (b.t as { value: string }).value).sort()).toEqual(["http://example.org/T", "http://example.org/x"]);
  });

  it("zero-or-more of an alternative (iri|iri)*", () => {
    const st = new QuadStore();
    st.insert({ s: iri("http://example.org/a"), p: iri("http://p1"), o: iri("http://example.org/b") });
    st.insert({ s: iri("http://example.org/b"), p: iri("http://p2"), o: iri("http://example.org/c") });
    const r = run(st, `SELECT ?y WHERE { <http://example.org/a> (<http://p1>|<http://p2>)* ?y }`);
    const values = r.bindings.map((b) => (b.y as { value: string }).value).sort();
    expect(values).toEqual(["http://example.org/a", "http://example.org/b", "http://example.org/c"]);
  });
});
