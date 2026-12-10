// End-to-end SPARQL tests over a synthetic glossarist-shaped store.
import { describe, expect, it } from "vitest";
import { QuadStore } from "../src/store.js";
import { iri, literal, blank, type Term } from "../src/terms.js";
import { readJsonld } from "../src/jsonld-reader.js";
import { parseQuery } from "../src/sparql-parser.js";
import { evaluate, SparqlTimeoutError } from "../src/sparql-evaluator.js";
import { serializeTurtle } from "../src/turtle-writer.js";
import { toJsonld } from "../src/jsonld-writer.js";

const G = "https://www.glossarist.org/ontologies/";
const SKOS = "http://www.w3.org/2004/02/skos/core#";
const CONCEPT = "https://example.org/concept/";

function makeStore(): QuadStore {
  const store = new QuadStore();
  const doc = {
    "@context": { gloss: G, skos: SKOS, rdf: "http://www.w3.org/1999/02/22-rdf-syntax-ns#", xsd: "http://www.w3.org/2001/XMLSchema#" },
    "@graph": [
      { "@id": `${CONCEPT}1`, "@type": ["gloss:Concept", "skos:Concept"], "gloss:identifier": "3.1", "skos:prefLabel": [{ "@language": "eng", "@value": "measurement" }, { "@language": "fra", "@value": "mesurage" }], "gloss:status": "valid" },
      { "@id": `${CONCEPT}2`, "@type": ["gloss:Concept", "skos:Concept"], "gloss:identifier": "3.2", "skos:prefLabel": [{ "@language": "eng", "@value": "measurement uncertainty" }, { "@language": "fra", "@value": "incertitude de mesure" }], "gloss:status": "superseded" },
      { "@id": `${CONCEPT}3`, "@type": "gloss:Concept", "gloss:identifier": "3.3", "skos:prefLabel": { "@language": "deu", "@value": "Messung" } },
    ],
  };
  for (const q of readJsonld(doc as never)) store.insert(q);
  return store;
}

function run(store: QuadStore, query: string) {
  return evaluate(store, parseQuery(query) as never) as never;
}

describe("SPARQL v0 end-to-end", () => {
  const store = makeStore();

  it("SELECT with BGP + DISTINCT + ORDER", () => {
    const q = parseQuery(`
      PREFIX skos: <${SKOS}>
      SELECT DISTINCT ?label WHERE { ?c a gloss:Concept ; skos:prefLabel ?label . } ORDER BY ?label`);
    const r = evaluate(store, q as never) as { vars: string[]; bindings: Record<string, Term>[] };
    expect(r.vars).toEqual(["label"]);
    expect(r.bindings).toHaveLength(5);
    expect(r.bindings).toHaveLength(5);
    const labels = r.bindings.map((b) => (b.label as { value: string; lang?: string }).value);
    expect(labels).toContain("mesurage");
    // cross-language literals are not comparable in SPARQL — order is
    // implementation-defined across languages, defined within a language.
    const eng = r.bindings.filter((b) => (b.label as { lang: string }).lang === "eng").map((b) => (b.label as { value: string }).value);
    expect(eng).toEqual(["measurement", "measurement uncertainty"]);
  });

  it("FILTER regex + lang()", () => {
    const q = parseQuery(`
      PREFIX skos: <${SKOS}>
      SELECT ?c ?label WHERE {
        ?c skos:prefLabel ?label .
        FILTER (regex(str(?label), "^measure") && lang(?label) = "eng")
      }`);
    const r = evaluate(store, q as never) as { bindings: Record<string, Term>[] };
    expect(r.bindings).toHaveLength(2); // measurement, measurement uncertainty
  });

  it("FILTER numeric-style status equality + OPTIONAL", () => {
    const q = parseQuery(`
      SELECT ?id ?status WHERE {
        ?c gloss:identifier ?id .
        OPTIONAL { ?c gloss:status ?status . }
      } ORDER BY ?id`);
    const r = evaluate(store, q as never) as { bindings: Record<string, Term>[] };
    expect(r.bindings).toHaveLength(3);
    const withStatus = r.bindings.filter((b) => b.status);
    expect(withStatus).toHaveLength(2); // concept 3 has no status → honest OPTIONAL
  });

  it("UNION", () => {
    const q = parseQuery(`
      SELECT ?label WHERE {
        { ?c gloss:status "superseded" . ?c skos:prefLabel ?label . }
        UNION
        { ?c gloss:identifier "3.3" . ?c skos:prefLabel ?label . }
      }`);
    const r = evaluate(store, q as never) as { bindings: Record<string, Term>[] };
    expect(r.bindings).toHaveLength(3); // superseded concept has eng+fra labels + Messung
  });

  it("ASK", () => {
    const q = parseQuery(`ASK WHERE { ?c gloss:identifier "3.1" }`);
    expect(evaluate(store, q as never)).toBe(true);
    const no = parseQuery(`ASK WHERE { ?c gloss:identifier "9.9" }`);
    expect(evaluate(store, no as never)).toBe(false);
  });

  it("LIMIT + OFFSET", () => {
    const q = parseQuery(`SELECT ?id WHERE { ?c gloss:identifier ?id } ORDER BY ?id LIMIT 2 OFFSET 1`);
    const r = evaluate(store, q as never) as { bindings: Record<string, Term>[] };
    expect(r.bindings.map((b) => (b.id as { value: string }).value)).toEqual(["3.2", "3.3"]);
  });

  it("CONSTRUCT drops unbound template triples", () => {
    const q = parseQuery(`
      CONSTRUCT { ?c skos:prefLabel ?label . ?c gloss:missing ?nothing . }
      WHERE { ?c skos:prefLabel ?label . FILTER (lang(?label) = "deu") }`);
    const r = evaluate(store, q as never) as { quads: unknown[] };
    expect(r.quads).toHaveLength(1);
  });

  it("timeout guard raises SparqlTimeoutError", async () => {
    const q = parseQuery(`SELECT ?a ?b WHERE { ?a ?p ?b } `);
    // large cross join: use the store's own triples twice to multiply
    const q2 = parseQuery(`SELECT ?a ?b WHERE { ?a ?p1 ?x . ?b ?p2 ?x }`);
    await expect(async () => {
      evaluate(store, q2 as never, { deadlineMs: Date.now() - 1 });
    }).rejects.toThrow();
  });

  it("FILTER >= and <= comparisons", () => {
    const q = parseQuery(`SELECT ?a WHERE { ?a <http://p> ?o . FILTER (?o >= "2") }`);
    const st = new QuadStore();
    st.insert({ s: { kind: "iri", value: "x:1" }, p: { kind: "iri", value: "http://p" }, o: { kind: "literal", value: "1" } });
    st.insert({ s: { kind: "iri", value: "x:2" }, p: { kind: "iri", value: "http://p" }, o: { kind: "literal", value: "2" } });
    st.insert({ s: { kind: "iri", value: "x:3" }, p: { kind: "iri", value: "http://p" }, o: { kind: "literal", value: "3" } });
    const r = evaluate(st, q as never) as unknown as { bindings: { a: { value: string } }[] };
    expect(r.bindings.map((b) => b.a.value).sort()).toEqual(["x:2", "x:3"]);
  });

  it("FILTER !bound(?v) over OPTIONAL", () => {
    const q = parseQuery(`SELECT ?a WHERE { ?a <http://p> ?o . OPTIONAL { ?a <http://q> ?q } FILTER (!bound(?q)) }`);
    const st = new QuadStore();
    st.insert({ s: { kind: "iri", value: "x:1" }, p: { kind: "iri", value: "http://p" }, o: { kind: "literal", value: "1" } });
    st.insert({ s: { kind: "iri", value: "x:2" }, p: { kind: "iri", value: "http://p" }, o: { kind: "literal", value: "2" } });
    st.insert({ s: { kind: "iri", value: "x:2" }, p: { kind: "iri", value: "http://q" }, o: { kind: "literal", value: "q" } });
    const r = evaluate(st, q as never) as unknown as { bindings: { a: { value: string } }[] };
    expect(r.bindings.map((b) => b.a.value)).toEqual(["x:1"]);
  });
});

describe("SPARQL subqueries", () => {
  const store = makeStore();

  it("subquery joins on shared variable", () => {
    const q = parseQuery(`
      SELECT ?c ?label WHERE {
        ?c a gloss:Concept .
        { SELECT ?c WHERE { ?c gloss:status "superseded" . } }
        ?c skos:prefLabel ?label .
      }`);
    const r = evaluate(store, q as never) as { bindings: Record<string, Term>[] };
    expect(r.bindings).toHaveLength(2); // superseded concept has eng + fra labels
    for (const b of r.bindings) expect((b.c as { value: string }).value).toBe(`${CONCEPT}2`);
  });

  it("subquery is evaluated independently: ORDER BY/LIMIT inside, projected vars only", () => {
    const q = parseQuery(`
      SELECT ?c ?label WHERE {
        { SELECT ?c WHERE { ?c gloss:identifier ?id . } ORDER BY DESC ?id LIMIT 1 }
        ?c skos:prefLabel ?label .
      }`);
    const r = evaluate(store, q as never) as { bindings: Record<string, Term>[] };
    expect(r.bindings).toHaveLength(1); // identifier 3.3 sorts last → one concept, one (deu) label
    expect((r.bindings[0].c as { value: string }).value).toBe(`${CONCEPT}3`);
  });

  it("subquery without shared variables produces a cross join", () => {
    const q = parseQuery(`
      SELECT ?c ?tag WHERE {
        ?c a gloss:Concept .
        { SELECT ?tag WHERE { ?d gloss:status ?tag . } }
      }`);
    const r = evaluate(store, q as never) as { bindings: Record<string, Term>[] };
    expect(r.bindings).toHaveLength(6); // 3 concepts x 2 statuses
  });

  it("subquery is projected: inner-only variables do not leak into the outer scope", () => {
    const q = parseQuery(`
      SELECT * WHERE {
        { SELECT ?c WHERE { ?c gloss:status "superseded" . } }
        ?c skos:prefLabel ?label .
      }`);
    const r = evaluate(store, q as never) as { vars: string[] };
    expect(r.vars.sort()).toEqual(["c", "label"].sort());
  });

  it("subquery respects the outer deadline", async () => {
    const q = parseQuery(`
      SELECT ?a ?b WHERE {
        { SELECT ?a ?b WHERE { ?a ?p1 ?x . ?b ?p2 ?x . } }
      }`);
    await expect(async () => evaluate(store, q as never, { deadlineMs: Date.now() - 1 })).rejects.toThrow(SparqlTimeoutError);
  });
});

describe("SPARQL BIND", () => {
  const store = makeStore();

  it("BIND computes a variable usable in FILTER", () => {
    const q = parseQuery(`
      SELECT ?c WHERE {
        ?c gloss:identifier ?id .
        BIND (str(?id) AS ?idStr)
        FILTER (?idStr = "3.2")
      }`);
    const r = evaluate(store, q as never) as { bindings: Record<string, Term>[] };
    expect(r.bindings).toHaveLength(1);
    expect((r.bindings[0].c as { value: string }).value).toBe(`${CONCEPT}2`);
  });

  it("BIND leaves the variable unbound on expression error", () => {
    const q = parseQuery(`
      SELECT ?c WHERE {
        ?c a gloss:Concept .
        BIND (datatype(?c) AS ?dt)
        FILTER (!bound(?dt))
      }`);
    const r = evaluate(store, q as never) as { bindings: Record<string, Term>[] };
    expect(r.bindings).toHaveLength(3); // datatype() of an IRI is a type error → ?dt unbound everywhere
  });

  it("BIND evaluates per solution", () => {
    const q = parseQuery(`
      SELECT ?c WHERE {
        ?c skos:prefLabel ?label .
        BIND (lang(?label) AS ?lang)
        FILTER (?lang = "deu")
      }`);
    const r = evaluate(store, q as never) as { bindings: Record<string, Term>[] };
    expect(r.bindings).toHaveLength(1);
    expect((r.bindings[0].c as { value: string }).value).toBe(`${CONCEPT}3`);
  });

  it("BIND composes with OPTIONAL (unbound stays unbound)", () => {
    const q = parseQuery(`
      SELECT ?c WHERE {
        ?c a gloss:Concept .
        OPTIONAL { ?c gloss:status ?status . }
        BIND (lang(?status) AS ?l)
        FILTER (!bound(?l))
      }`);
    const r = evaluate(store, q as never) as { bindings: Record<string, Term>[] };
    expect(r.bindings).toHaveLength(1); // plain-literal statuses bind ?l to "" (lang-exists); only statusless concept 3 has ?l unbound
    expect((r.bindings[0].c as { value: string }).value).toBe(`${CONCEPT}3`);
  });
});

describe("SPARQL MINUS", () => {
  const store = makeStore();

  it("MINUS removes solutions compatible on the shared domain", () => {
    const q = parseQuery(`
      SELECT ?c WHERE {
        ?c a gloss:Concept .
        MINUS { ?c gloss:status "superseded" . }
      }`);
    const r = evaluate(store, q as never) as { bindings: Record<string, Term>[] };
    expect(r.bindings).toHaveLength(2); // superseded concept 2 removed
    const ids = r.bindings.map((b) => (b.c as { value: string }).value).sort();
    expect(ids).toEqual([`${CONCEPT}1`, `${CONCEPT}3`]);
  });

  it("MINUS with a disjoint domain removes nothing (SPARQL 1.1 compat rule)", () => {
    const q = parseQuery(`
      SELECT ?c WHERE {
        ?c a gloss:Concept .
        MINUS { ?d gloss:status "superseded" . }
      }`);
    const r = evaluate(store, q as never) as { bindings: Record<string, Term>[] };
    expect(r.bindings).toHaveLength(3); // no shared variables → nothing removed
  });

  it("MINUS is evaluated independently of outer bindings", () => {
    const q = parseQuery(`
      SELECT ?c ?label WHERE {
        ?c gloss:identifier "3.1" .
        ?c skos:prefLabel ?label .
        MINUS { ?x gloss:status "superseded" . }
      }`);
    const r = evaluate(store, q as never) as { bindings: Record<string, Term>[] };
    expect(r.bindings).toHaveLength(2); // the MINUS branch matches on its own; disjoint ?x keeps all rows
  });
});

describe("SPARQL EXISTS / NOT EXISTS", () => {
  const store = makeStore();

  it("EXISTS keeps solutions where the pattern matches with the row substituted", () => {
    const q = parseQuery(`
      SELECT ?c WHERE {
        ?c a gloss:Concept .
        FILTER (EXISTS { ?c gloss:status ?s . })
      }`);
    const r = evaluate(store, q as never) as { bindings: Record<string, Term>[] };
    const ids = r.bindings.map((b) => (b.c as { value: string }).value).sort();
    expect(ids).toEqual([`${CONCEPT}1`, `${CONCEPT}2`]); // concept 3 has no status
  });

  it("NOT EXISTS is the complement (classic anti-join)", () => {
    const q = parseQuery(`
      SELECT ?c WHERE {
        ?c a gloss:Concept .
        FILTER (NOT EXISTS { ?c gloss:status ?s . })
      }`);
    const r = evaluate(store, q as never) as { bindings: Record<string, Term>[] };
    expect(r.bindings).toHaveLength(1);
    expect((r.bindings[0].c as { value: string }).value).toBe(`${CONCEPT}3`);
  });

  it("EXISTS works as a bare FILTER constraint (no parentheses)", () => {
    const q = parseQuery(`
      SELECT ?c WHERE {
        ?c a gloss:Concept .
        FILTER EXISTS { ?c gloss:status "valid" . }
      }`);
    const r = evaluate(store, q as never) as { bindings: Record<string, Term>[] };
    expect(r.bindings).toHaveLength(1);
    expect((r.bindings[0].c as { value: string }).value).toBe(`${CONCEPT}1`);
  });

  it("EXISTS composes inside boolean expressions", () => {
    const q = parseQuery(`
      SELECT ?c WHERE {
        ?c skos:prefLabel ?label .
        FILTER (lang(?label) = "eng" && NOT EXISTS { ?c gloss:status "superseded" . })
      }`);
    const r = evaluate(store, q as never) as { bindings: Record<string, Term>[] };
    expect(r.bindings).toHaveLength(1); // only concept 1 has an eng label and is not superseded
    expect((r.bindings[0].c as { value: string }).value).toBe(`${CONCEPT}1`);
  });
});

describe("SPARQL DESCRIBE (simple DESCRIBE over the queried dataset view)", () => {
  // ex:a --ex:related--> ex:b        ex:a also appears on the object side
  // ex:a --ex:label--> "A"           (ex:c --ex:related--> ex:a)
  // ex:b --ex:label--> "B"
  // ex:d --ex:label--> "D" and ex:d --ex:related--> ex:d (self-referencing)
  function makeDescribeStore(): QuadStore {
    const st = new QuadStore();
    const I = (v: string) => iri(v);
    st.insert({ s: I("ex:a"), p: I("ex:related"), o: I("ex:b") });
    st.insert({ s: I("ex:a"), p: I("ex:label"), o: literal("A") });
    st.insert({ s: I("ex:b"), p: I("ex:label"), o: literal("B") });
    st.insert({ s: I("ex:c"), p: I("ex:related"), o: I("ex:a") });
    st.insert({ s: I("ex:d"), p: I("ex:related"), o: I("ex:d") });
    st.insert({ s: I("ex:d"), p: I("ex:label"), o: literal("D") });
    return st;
  }
  const st = makeDescribeStore();
  const quadSet = (quads: { s: Term; p: Term; o: Term }[]) =>
    new Set(quads.map((q) => `${q.s.value}|${q.p.value}|${(q.o as { value: string }).value}`));
  const runDescribe = (query: string) => evaluate(st, parseQuery(query) as never) as { quads: { s: Term; p: Term; o: Term }[] };

  it("DESCRIBE <iri> returns the symmetric closure: subject side + object side", () => {
    const r = runDescribe(`DESCRIBE <ex:a>`);
    expect(r.quads).toHaveLength(3);
    expect(quadSet(r.quads)).toEqual(new Set([
      "ex:a|ex:related|ex:b", // subject side
      "ex:a|ex:label|A", // subject side
      "ex:c|ex:related|ex:a", // object side
    ]));
  });

  it("a self-referencing triple (term on both sides) is emitted once", () => {
    const r = runDescribe(`DESCRIBE <ex:d>`);
    expect(r.quads).toHaveLength(2);
    expect(quadSet(r.quads)).toEqual(new Set([
      "ex:d|ex:label|D",
      "ex:d|ex:related|ex:d",
    ]));
  });

  it("unknown resource yields an honest empty graph", () => {
    const r = runDescribe(`DESCRIBE <ex:zzz>`);
    expect(r.quads).toEqual([]);
  });

  it("DESCRIBE with WHERE: distinct bound values of the described var, closure union", () => {
    const r = runDescribe(`DESCRIBE ?c WHERE { ?c <ex:label> "A" . }`);
    expect(r.quads).toHaveLength(3); // ?c binds ex:a → a's symmetric closure
    expect(quadSet(r.quads)).toEqual(new Set([
      "ex:a|ex:related|ex:b",
      "ex:a|ex:label|A",
      "ex:c|ex:related|ex:a",
    ]));
  });

  it("multiple described terms: closures union without duplicate triples", () => {
    const r = runDescribe(`DESCRIBE <ex:a> <ex:b>`);
    expect(r.quads).toHaveLength(4); // a's 3 + b's 1 — the shared (a related b) triple appears once
    expect(quadSet(r.quads)).toEqual(new Set([
      "ex:a|ex:related|ex:b",
      "ex:a|ex:label|A",
      "ex:c|ex:related|ex:a",
      "ex:b|ex:label|B",
    ]));
  });

  it("mixed IRI + WHERE-bound variable terms", () => {
    const r = runDescribe(`DESCRIBE <ex:b> ?c WHERE { ?c <ex:label> "A" . }`);
    expect(r.quads).toHaveLength(4); // b's closure + a's closure
    expect(quadSet(r.quads)).toEqual(new Set([
      "ex:a|ex:related|ex:b",
      "ex:a|ex:label|A",
      "ex:c|ex:related|ex:a",
      "ex:b|ex:label|B",
    ]));
  });

  it("DESCRIBE * describes every value bound by the WHERE clause", () => {
    const r = runDescribe(`DESCRIBE * WHERE { ?c <ex:label> ?l . }`);
    expect(r.quads).toHaveLength(6); // a (3) + b (1) + d (2)
    expect(quadSet(r.quads)).toEqual(new Set([
      "ex:a|ex:related|ex:b",
      "ex:a|ex:label|A",
      "ex:c|ex:related|ex:a",
      "ex:b|ex:label|B",
      "ex:d|ex:label|D",
      "ex:d|ex:related|ex:d",
    ]));
  });

  it("DESCRIBE ?var without WHERE is honestly empty (nothing binds the var)", () => {
    const r = runDescribe(`DESCRIBE ?c`);
    expect(r.quads).toEqual([]);
  });

  it("parser rejects DESCRIBE with neither a resource nor *", () => {
    expect(() => parseQuery(`DESCRIBE WHERE { ?c <ex:label> "A" }`)).toThrow();
    expect(() => parseQuery(`DESCRIBE`)).toThrow();
  });

  it("result serializes through the existing graph formats (turtle, JSON-LD)", () => {
    const r = runDescribe(`DESCRIBE <ex:a>`);
    const ttl = serializeTurtle(r.quads);
    // the object-side triple is grouped under its own subject
    expect(ttl).toContain("<ex:related> <ex:a>");
    expect(ttl).toContain("<ex:label> \"A\"");
    const doc = toJsonld(r.quads, { x: "ex:" });
    const ids = (doc["@graph"] as { "@id": string }[]).map((n) => n["@id"]).sort();
    expect(ids).toEqual(["x:a", "x:c"]);
  });
});
