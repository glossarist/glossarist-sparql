// Property paths per SPARQL 1.1 §9 and §18.4: AlternativePath (p1|p2),
// ZeroOrMorePath (p*), OneOrMorePath (p+), ZeroOrOnePath (p?), and inverse
// (^elt) — composed per the Path grammar (`|` binds loosest; `^` and the
// postfix mods bind tighter). Zero-length paths include the endpoint itself
// for * and ? but not for + unless a cycle reaches it; * and + never
// introduce duplicate nodes per §9.4; ALP visited-sets protect against cycles.
import { describe, expect, it } from "vitest";
import { QuadStore } from "../src/store.js";
import { iri, literal, type Term } from "../src/terms.js";
import { parseQuery, type PathExpr } from "../src/sparql-parser.js";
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

  it("alternatives are set-union per §18.4: one row per distinct node, not per quad", () => {
    const st = new QuadStore();
    // both p1 and p2 connect a→b — the union is a set, so exactly one solution
    st.insert({ s: iri("http://example.org/a"), p: iri("http://p1"), o: iri("http://example.org/b") });
    st.insert({ s: iri("http://example.org/a"), p: iri("http://p2"), o: iri("http://example.org/b") });
    const r = run(st, `SELECT ?y WHERE { <http://example.org/a> <http://p1>|<http://p2> ?y }`);
    expect(r.bindings).toHaveLength(1);
    expect((r.bindings[0].y as { value: string }).value).toBe("http://example.org/b");
  });
});

describe("SPARQL property paths: OneOrMorePath (+)", () => {
  const store = makeStore();

  it("excludes the start unless reached in >=1 hop (chain)", () => {
    const r = run(store, `SELECT ?n WHERE { <${C}ch3> <${BROADER}>+ ?n }`);
    const values = r.bindings.map((b) => (b.n as { value: string }).value).sort();
    // ch2 → ch1 → scheme; ch3 itself is NOT a solution (no zero-length step)
    expect(values).toEqual([C + "ch1", C + "ch2", SCHEME]);
  });

  it("includes the start when a cycle reaches it (§18.4 ALP)", () => {
    const r = run(store, `SELECT ?n WHERE { <${C}d1> <${BROADER}>+ ?n }`);
    const values = r.bindings.map((b) => (b.n as { value: string }).value).sort();
    expect(values).toEqual([C + "d1", C + "d2"]); // d1 → d2 → d1: d1 is reachable in 2 hops
  });

  it("includes the start on a self-loop", () => {
    const r = run(store, `SELECT ?n WHERE { <${C}s> <${BROADER}>+ ?n }`);
    expect(r.bindings).toHaveLength(1);
    expect((r.bindings[0].n as { value: string }).value).toBe(`${C}s`);
  });

  it("var-var enumerates >=1-hop pairs only (no zero-length self pairs)", () => {
    const st = new QuadStore();
    st.insert({ s: iri("ex:a"), p: iri("http://p"), o: iri("ex:b") });
    st.insert({ s: iri("ex:b"), p: iri("http://p"), o: iri("ex:c") });
    const r = run(st, `SELECT ?x ?y WHERE { ?x <http://p>+ ?y }`);
    const pairs = r.bindings.map((b) => `${(b.x as { value: string }).value}->${(b.y as { value: string }).value}`).sort();
    expect(pairs).toEqual(["ex:a->ex:b", "ex:a->ex:c", "ex:b->ex:c"]);
  });

  it("both endpoints bound is a >=1-hop existence test", () => {
    expect(run(store, `ASK WHERE { <${C}ch3> <${BROADER}>+ <${SCHEME}> }`)).toBe(true);
    expect(run(store, `ASK WHERE { <${C}ch3> <${BROADER}>+ <${C}ch3> }`)).toBe(false); // acyclic: no >=1-hop self path
    expect(run(store, `ASK WHERE { <${C}d1> <${BROADER}>+ <${C}d1> }`)).toBe(true); // cycle
  });

  it("backward reachability with a bound object (no zero-length row)", () => {
    const r = run(store, `SELECT ?c WHERE { ?c <${BROADER}>+ <${SCHEME}> }`);
    // same reachers as *, minus the scheme's own zero-length row
    expect(r.bindings).toHaveLength(103);
    expect(r.bindings.map((b) => (b.c as { value: string }).value)).not.toContain(SCHEME);
  });

  it("one-or-more of an alternative", () => {
    const st = new QuadStore();
    st.insert({ s: iri("http://example.org/a"), p: iri("http://p1"), o: iri("http://example.org/b") });
    st.insert({ s: iri("http://example.org/b"), p: iri("http://p2"), o: iri("http://example.org/c") });
    const r = run(st, `SELECT ?y WHERE { <http://example.org/a> (<http://p1>|<http://p2>)+ ?y }`);
    const values = r.bindings.map((b) => (b.y as { value: string }).value).sort();
    expect(values).toEqual(["http://example.org/b", "http://example.org/c"]); // a excluded
  });
});

describe("SPARQL property paths: inverse (^elt)", () => {
  const store = makeStore();

  it("swaps subject/object at the leaf (bound subject walks children)", () => {
    const r = run(store, `SELECT ?c WHERE { <${SCHEME}> ^<${BROADER}> ?c }`);
    const values = r.bindings.map((b) => (b.c as { value: string }).value).sort();
    // direct children of the scheme: concepts 1..10 + ch1
    expect(values).toEqual([C + "1", C + "10", C + "2", C + "3", C + "4", C + "5", C + "6", C + "7", C + "8", C + "9", C + "ch1"]);
  });

  it("?x ^p ?y is exactly ?y p ?x", () => {
    const st = new QuadStore();
    st.insert({ s: iri("ex:a"), p: iri("http://p"), o: iri("ex:b") });
    const fwd = run(st, `SELECT ?s ?o WHERE { ?s <http://p> ?o }`);
    const inv = run(st, `SELECT ?x ?y WHERE { ?x ^<http://p> ?y }`);
    expect(inv.bindings.map((b) => `${(b.x as { value: string }).value}->${(b.y as { value: string }).value}`))
      .toEqual(fwd.bindings.map((b) => `${(b.o as { value: string }).value}->${(b.s as { value: string }).value}`));
  });

  it("precedence per the grammar: ^p1|p2 parses as (^p1)|p2 — p2 stays forward", () => {
    const st = new QuadStore();
    st.insert({ s: iri("ex:a"), p: iri("http://p1"), o: iri("ex:b") }); // a p1 b
    st.insert({ s: iri("ex:c"), p: iri("http://p2"), o: iri("ex:b") }); // c p2 b
    const r = run(st, `SELECT ?x ?y WHERE { ?x ^<http://p1>|<http://p2> ?y }`);
    const pairs = r.bindings.map((b) => `${(b.x as { value: string }).value}->${(b.y as { value: string }).value}`).sort();
    // (^p1) from b → a; (p2) from c → b. The misparse ^(p1|p2) would add b->c.
    expect(pairs).toEqual(["ex:b->ex:a", "ex:c->ex:b"]);
  });

  it("inverse of a closure: ^p* equals the backward closure with self", () => {
    const r = run(store, `SELECT ?n WHERE { <${SCHEME}> ^<${BROADER}>* ?n }`);
    // nodes from which the scheme is reachable in * hops — same set as
    // ?c <BROADER>* <SCHEME> (104 rows incl. the scheme's zero-length self)
    expect(r.bindings).toHaveLength(104);
    const ids = r.bindings.map((b) => (b.n as { value: string }).value);
    expect(ids).toContain(C + "100");
    expect(ids).toContain(SCHEME);
  });

  it("inverse of one-or-more: ^p+ equals the >=1-hop backward closure", () => {
    const r = run(store, `SELECT ?n WHERE { <${SCHEME}> ^<${BROADER}>+ ?n }`);
    expect(r.bindings).toHaveLength(103); // matches ?c <BROADER>+ <SCHEME>
  });
});

describe("SPARQL property paths: ZeroOrOnePath (?)", () => {
  const store = makeStore();

  it("includes self plus exactly one hop, distinct", () => {
    const r = run(store, `SELECT ?n WHERE { <${C}ch3> <${BROADER}>? ?n }`);
    const values = r.bindings.map((b) => (b.n as { value: string }).value).sort();
    expect(values).toEqual([C + "ch2", C + "ch3"]); // no ch1/scheme (2+ hops), no duplicates
  });

  it("a self-loop yields one row, not two", () => {
    const r = run(store, `SELECT ?n WHERE { <${C}s> <${BROADER}>? ?n }`);
    expect(r.bindings).toHaveLength(1);
    expect((r.bindings[0].n as { value: string }).value).toBe(`${C}s`);
  });

  it("both endpoints bound: zero-length or one hop", () => {
    expect(run(store, `ASK WHERE { <${C}ch3> <${BROADER}>? <${C}ch3> }`)).toBe(true);
    expect(run(store, `ASK WHERE { <${C}ch3> <${BROADER}>? <${C}ch2> }`)).toBe(true);
    expect(run(store, `ASK WHERE { <${C}ch3> <${BROADER}>? <${SCHEME}> }`)).toBe(false);
  });

  it("bare ? does not clash with ?var (the spec's Var/PathMod disambiguation)", () => {
    const st = new QuadStore();
    st.insert({ s: iri("ex:a"), p: iri("http://p"), o: iri("ex:b") });
    const r = run(st, `SELECT ?x ?y WHERE { ?x <http://p>? ?y }`);
    const pairs = r.bindings.map((b) => `${(b.x as { value: string }).value}->${(b.y as { value: string }).value}`).sort();
    // zero-length self rows for every node + the one-hop row; ?y parses fine
    expect(pairs).toEqual(["ex:a->ex:a", "ex:a->ex:b", "ex:b->ex:b"]);
  });

  it("inverse with a mod: ^p? is self plus one backward hop", () => {
    const r = run(store, `SELECT ?n WHERE { <${SCHEME}> ^<${BROADER}>? ?n }`);
    const values = r.bindings.map((b) => (b.n as { value: string }).value).sort();
    expect(values).toEqual([C + "1", C + "10", C + "2", C + "3", C + "4", C + "5", C + "6", C + "7", C + "8", C + "9", C + "ch1", SCHEME]);
  });
});

describe("SPARQL property paths: nested compositions", () => {
  /** a -p1-> b; c -p2-> b; a -q-> c2 -q-> d */
  function composeStore(): QuadStore {
    const st = new QuadStore();
    st.insert({ s: iri("ex:a"), p: iri("http://p1"), o: iri("ex:b") }); // a → b (p1)
    st.insert({ s: iri("ex:c"), p: iri("http://p2"), o: iri("ex:b") }); // c → b (p2)
    st.insert({ s: iri("ex:a"), p: iri("http://q"), o: iri("ex:c2") }); // a → c2 (q)
    st.insert({ s: iri("ex:c2"), p: iri("http://q"), o: iri("ex:d") }); // c2 → d (q)
    return st;
  }
  const vals = (rows: Record<string, Term>[], key: string) => rows.map((b) => (b[key] as { value: string }).value).sort();

  it("(^a|b)+ — inverse and forward legs composed under one-or-more", () => {
    const st = new QuadStore();
    st.insert({ s: iri("ex:b"), p: iri("http://p1"), o: iri("ex:a") }); // b → a, so ^p1 from a reaches b
    st.insert({ s: iri("ex:a"), p: iri("http://q"), o: iri("ex:c2") }); // a → c2 (q)
    st.insert({ s: iri("ex:c2"), p: iri("http://q"), o: iri("ex:d") }); // c2 → d (q)
    const r = run(st, `SELECT ?y WHERE { <ex:a> (^<http://p1>|<http://q>)+ ?y }`);
    // from a: ^p1 → {b}; q → {c2}; then from c2: q → {d}
    expect(vals(r.bindings, "y")).toEqual(["ex:b", "ex:c2", "ex:d"]);
  });

  it("(a|^b)* — forward and inverse legs composed under zero-or-more", () => {
    const r = run(composeStore(), `SELECT ?y WHERE { <ex:a> (<http://p1>|^<http://p2>)* ?y }`);
    // from a: p1 → {b}; from b: ^p2 → {c}; self via the zero-length step
    expect(vals(r.bindings, "y")).toEqual(["ex:a", "ex:b", "ex:c"]);
  });

  it("(p*)* — closure of a closure (legal via the parenthesized primary)", () => {
    const r = run(composeStore(), `SELECT ?y WHERE { <ex:a> (<http://q>*)* ?y }`);
    expect(vals(r.bindings, "y")).toEqual(["ex:a", "ex:c2", "ex:d"]);
  });

  it("p1|p2+ — the mod binds to p2 only (grammar precedence)", () => {
    const st = new QuadStore();
    st.insert({ s: iri("ex:a"), p: iri("http://p1"), o: iri("ex:b") });
    st.insert({ s: iri("ex:b"), p: iri("http://p2"), o: iri("ex:c") });
    const r = run(st, `SELECT ?x ?y WHERE { ?x <http://p1>|<http://p2>+ ?y }`);
    const pairs = r.bindings.map((b) => `${(b.x as { value: string }).value}->${(b.y as { value: string }).value}`).sort();
    // correct parse (p1|(p2+)): a→b via p1, b→c via p2+. The misparse
    // ((p1|p2)+) would add a→c (b reached via p1, then + continues via p2).
    expect(pairs).toEqual(["ex:a->ex:b", "ex:b->ex:c"]);
  });

  it("inverse chain under a closure: (^p)+ walks the reversed graph transitively", () => {
    const r = run(makeStore(), `SELECT ?c WHERE { <${SCHEME}> (^<${BROADER}>)+ ?c }`);
    // downward from the scheme at >=1 hop: every concept + ch1..ch3
    expect(r.bindings).toHaveLength(103);
    const ids = r.bindings.map((b) => (b.c as { value: string }).value);
    expect(ids).toContain(C + "100");
    expect(ids).not.toContain(SCHEME);
    // bound-object form asks for the scheme's >=1-hop ancestors — the scheme
    // is the root, so there are none
    expect(run(makeStore(), `SELECT ?c WHERE { ?c (^<${BROADER}>)+ <${SCHEME}> }`).bindings).toHaveLength(0);
  });
});

describe("SPARQL property path grammar (parse-level)", () => {
  /** Extracts the single path element of a one-triple WHERE clause. */
  const verbPath = (q: string): PathExpr => {
    const parsed = parseQuery(q) as { form: string; where: { type: string; path?: PathExpr }[] };
    const el = parsed.where[0];
    if (el.type !== "path" || !el.path) throw new Error("expected a path element");
    return el.path;
  };

  it("^p1|p2 → alt[inverse(p1), p2]", () => {
    expect(verbPath(`SELECT * WHERE { ?s ^<http://p1>|<http://p2> ?o }`)).toEqual({
      type: "alt", options: [{ type: "inverse", inner: { type: "iri", iri: iri("http://p1") } }, { type: "iri", iri: iri("http://p2") }],
    });
  });

  it("(^a|b)+ → oneOrMore[alt[inverse(a), b]]", () => {
    expect(verbPath(`SELECT * WHERE { ?s (^<http://a>|<http://b>)+ ?o }`)).toEqual({
      type: "oneOrMore", inner: {
        type: "alt", options: [{ type: "inverse", inner: { type: "iri", iri: iri("http://a") } }, { type: "iri", iri: iri("http://b") }],
      },
    });
  });

  it("(a|^b)* → zeroOrMore[alt[a, inverse(b)]]", () => {
    expect(verbPath(`SELECT * WHERE { ?s (<http://a>|^<http://b>)* ?o }`)).toEqual({
      type: "zeroOrMore", inner: {
        type: "alt", options: [{ type: "iri", iri: iri("http://a") }, { type: "inverse", inner: { type: "iri", iri: iri("http://b") } }],
      },
    });
  });

  it("^a* → inverse of the closure (mod binds before the inverse)", () => {
    expect(verbPath(`SELECT * WHERE { ?s ^<http://a>* ?o }`)).toEqual({
      type: "inverse", inner: { type: "zeroOrMore", inner: { type: "iri", iri: iri("http://a") } },
    });
  });

  it("p? → zeroOrOne; a bare ? is a PathMod, ?var is a variable", () => {
    expect(verbPath(`SELECT * WHERE { ?s <http://p>? ?o }`)).toEqual({ type: "zeroOrOne", inner: { type: "iri", iri: iri("http://p") } });
  });

  it("p** is a syntax error (one PathMod per PathElt, as in the grammar)", () => {
    expect(() => parseQuery(`SELECT * WHERE { ?s <http://p>** ?o }`)).toThrow();
  });

  it("p/q (sequence) reports the honest unsupported error", () => {
    expect(() => parseQuery(`SELECT * WHERE { ?s <http://p>/<http://q> ?o }`)).toThrow(/sequence paths/);
  });
});
