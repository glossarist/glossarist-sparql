// Aggregates, GROUP BY, HAVING, and (expr AS ?var) projection per
// SPARQL 1.1 (https://www.w3.org/TR/sparql11-query/ §11, §16.1.2, §18.5.1).
// Empty-group semantics follow §18.5.1 exactly: COUNT=0, SUM=0, AVG=0,
// GROUP_CONCAT="", MIN/MAX/SAMPLE = error → unbound.
import { describe, expect, it } from "vitest";
import { QuadStore } from "../src/store.js";
import { iri, literal, type Term } from "../src/terms.js";
import { parseQuery, SparqlSyntaxError } from "../src/sparql-parser.js";
import { evaluate } from "../src/sparql-evaluator.js";

const G = "https://www.glossarist.org/ontologies/";
const RDF_TYPE = "http://www.w3.org/1999/02/22-rdf-syntax-ns#type";
const SKOS = "http://www.w3.org/2004/02/skos/core#";
const CONCEPT = "https://example.org/concept/";
const XSD = "http://www.w3.org/2001/XMLSchema#";
const BOOKS = "http://books.example/";

function makeStore(): QuadStore {
  const store = new QuadStore();
  const insert = (s: Term, p: string, o: Term) => store.insert({ s, p: iri(p), o });
  const num = (n: number) => literal(String(n), { datatype: `${XSD}integer` });
  const concept = (n: number, status?: string) => {
    const c = iri(`${CONCEPT}${n}`);
    insert(c, RDF_TYPE, iri(`${G}Concept`));
    insert(c, `${G}identifier`, literal(String(n)));
    if (status !== undefined) insert(c, `${G}status`, literal(status));
    return c;
  };
  // Spec §11.1 example shape: orgs → authors → books → prices.
  const org1 = iri(`${BOOKS}org1`), org2 = iri(`${BOOKS}org2`);
  const auth1 = iri(`${BOOKS}auth1`), auth2 = iri(`${BOOKS}auth2`), auth3 = iri(`${BOOKS}auth3`);
  insert(org1, `${BOOKS}affiliates`, auth1);
  insert(org1, `${BOOKS}affiliates`, auth2);
  insert(org2, `${BOOKS}affiliates`, auth3);
  insert(auth1, `${BOOKS}writesBook`, iri(`${BOOKS}book1`));
  insert(auth1, `${BOOKS}writesBook`, iri(`${BOOKS}book2`));
  insert(auth2, `${BOOKS}writesBook`, iri(`${BOOKS}book3`));
  insert(auth3, `${BOOKS}writesBook`, iri(`${BOOKS}book4`));
  insert(iri(`${BOOKS}book1`), `${BOOKS}price`, num(9));
  insert(iri(`${BOOKS}book2`), `${BOOKS}price`, num(5));
  insert(iri(`${BOOKS}book3`), `${BOOKS}price`, num(7));
  insert(iri(`${BOOKS}book4`), `${BOOKS}price`, num(7));
  // Concepts with labels for COUNT/GROUP_CONCAT tests (concept 3 has no status).
  const c1 = concept(1, "valid");
  const c2 = concept(2, "superseded");
  concept(3);
  insert(c1, `${SKOS}prefLabel`, literal("measurement", "en"));
  insert(c2, `${SKOS}prefLabel`, literal("measurement uncertainty", "en"));
  return store;
}

function run(store: QuadStore, query: string): { vars: string[]; bindings: Record<string, Term>[] } {
  return evaluate(store, parseQuery(query) as never) as never;
}

// The spec's §11.1 example: expected totalPrice 21 for org1 (9+5+7), org2's 7 filtered by HAVING.
describe("SPARQL aggregates (spec §11.1 example)", () => {
  const store = makeStore();

  it("SUM with GROUP BY ?org equals 21 over the spec fixture", () => {
    const r = run(store, `
      PREFIX : <http://books.example/>
      SELECT (SUM(?lprice) AS ?totalPrice)
      WHERE {
        ?org :affiliates ?auth .
        ?auth :writesBook ?book .
        ?book :price ?lprice .
      }
      GROUP BY ?org`);
    expect(r.vars).toContain("totalPrice");
    expect(r.bindings).toHaveLength(2); // one row per org
    const totals = r.bindings.map((b) => Number((b.totalPrice as { value: string }).value)).sort((a, b) => a - b);
    expect(totals).toEqual([7, 21]); // org1: 9+5+7=21, org2: 7
  });

  it("the full §11.1 query with HAVING (SUM(?lprice) > 10) keeps only org1", () => {
    const r = run(store, `
      PREFIX : <http://books.example/>
      SELECT (SUM(?lprice) AS ?totalPrice)
      WHERE {
        ?org :affiliates ?auth .
        ?auth :writesBook ?book .
        ?book :price ?lprice .
      }
      GROUP BY ?org
      HAVING (SUM(?lprice) > 10)`);
    expect(r.bindings).toHaveLength(1);
    expect(Number((r.bindings[0].totalPrice as { value: string }).value)).toBe(21);
  });

  it("SUM result is xsd:integer over integer inputs", () => {
    const r = run(store, `
      PREFIX : <http://books.example/>
      SELECT (SUM(?lprice) AS ?t) WHERE { ?b :price ?lprice }`);
    expect(r.bindings[0].t).toEqual(literal("28", { datatype: `${XSD}integer` })); // 9+5+7+7
  });
});

describe("SPARQL aggregates without GROUP BY (implicit single group)", () => {
  const store = makeStore();

  it("COUNT(*) over all solutions", () => {
    const r = run(store, `SELECT (COUNT(*) AS ?n) WHERE { ?c a <${G}Concept> }`);
    expect(r.bindings).toHaveLength(1);
    expect(r.bindings[0].n).toEqual(literal("3", { datatype: `${XSD}integer` }));
  });

  it("COUNT(?x) counts bound values only", () => {
    const r = run(store, `SELECT (COUNT(?s) AS ?n) WHERE { ?c <${G}status> ?s }`);
    expect(Number((r.bindings[0].n as { value: string }).value)).toBe(2); // concept 3 has no status
  });

  it("COUNT(DISTINCT ?x) deduplicates", () => {
    const r = run(store, `
      PREFIX : <http://books.example/>
      SELECT (COUNT(?p) AS ?all) (COUNT(DISTINCT ?p) AS ?distinct)
      WHERE { ?b :price ?p }`);
    // prices 9, 5, 7, 7 → 4 values, 3 distinct
    expect(Number((r.bindings[0].all as { value: string }).value)).toBe(4);
    expect(Number((r.bindings[0].distinct as { value: string }).value)).toBe(3);
  });

  it("COUNT(DISTINCT *) counts distinct solutions (spec §18.5.1 special case)", () => {
    const r = run(store, `
      PREFIX : <http://books.example/>
      SELECT (COUNT(DISTINCT *) AS ?n) WHERE { ?auth :writesBook ?book . ?book :price ?p }`);
    // 4 (auth, book, price) rows; all distinct
    expect(Number((r.bindings[0].n as { value: string }).value)).toBe(4);
  });

  it("implicit group over zero solutions: one row, COUNT=0, SUM=0, AVG=0 (§18.5.1)", () => {
    const r = run(store, `
      SELECT (COUNT(*) AS ?n) (SUM(?v) AS ?sum) (AVG(?v) AS ?avg)
      WHERE { ?c a <${G}Nothing> }`);
    expect(r.bindings).toHaveLength(1);
    expect(r.bindings[0].n).toEqual(literal("0", { datatype: `${XSD}integer` }));
    expect(r.bindings[0].sum).toEqual(literal("0", { datatype: `${XSD}integer` }));
    expect(Number((r.bindings[0].avg as { value: string }).value)).toBe(0);
  });

  it("implicit group over zero solutions: MIN/MAX/SAMPLE unbound, GROUP_CONCAT empty string", () => {
    const r = run(store, `
      SELECT (MIN(?v) AS ?min) (MAX(?v) AS ?max) (SAMPLE(?v) AS ?sample) (GROUP_CONCAT(?v) AS ?gc)
      WHERE { ?c a <${G}Nothing> }`);
    expect(r.bindings).toHaveLength(1);
    expect(r.bindings[0].min).toBeUndefined();
    expect(r.bindings[0].max).toBeUndefined();
    expect(r.bindings[0].sample).toBeUndefined();
    expect(r.bindings[0].gc).toEqual(literal("")); // §18.5.1.7: GroupConcat(S, sep) = "" where |S| = 0
  });

  it("MIN, MAX, AVG over integers", () => {
    const r = run(store, `
      PREFIX : <http://books.example/>
      SELECT (MIN(?p) AS ?min) (MAX(?p) AS ?max) (AVG(?p) AS ?avg)
      WHERE { ?b :price ?p }`);
    expect(r.bindings[0].min).toEqual(literal("5", { datatype: `${XSD}integer` }));
    expect(r.bindings[0].max).toEqual(literal("9", { datatype: `${XSD}integer` }));
    expect(Number((r.bindings[0].avg as { value: string }).value)).toBe(7); // 28/4
  });

  it("AVG produces a decimal for a non-integral mean", () => {
    // 9 + 5 = 14 over auth1's two books → 7; use a dedicated odd triple set for 1.5
    const st = new QuadStore();
    st.insert({ s: iri("x:1"), p: iri("http://p/w"), o: literal("1", { datatype: `${XSD}integer` }) });
    st.insert({ s: iri("x:2"), p: iri("http://p/w"), o: literal("2", { datatype: `${XSD}integer` }) });
    const r = run(st, `SELECT (AVG(?w) AS ?avg) WHERE { ?s <http://p/w> ?w }`);
    expect(Number((r.bindings[0].avg as { value: string }).value)).toBe(1.5);
    expect((r.bindings[0].avg as { datatype?: string }).datatype).toBe(`${XSD}decimal`);
  });

  it("SAMPLE returns one value from the group", () => {
    const r = run(store, `
      PREFIX : <http://books.example/>
      SELECT (SAMPLE(?p) AS ?s) WHERE { ?b :price ?p }`);
    const values = ["5", "7", "9"];
    expect(values).toContain((r.bindings[0].s as { value: string }).value);
  });

  it("GROUP_CONCAT joins with a space by default and with SEPARATOR when given", () => {
    const r = run(store, `
      PREFIX : <http://books.example/>
      SELECT (GROUP_CONCAT(?p) AS ?default) (GROUP_CONCAT(?p; SEPARATOR="|") AS ?piped)
      WHERE { ?b :price ?p . FILTER (?p != "7") }`);
    // values 9, 5 in group order; default separator U+0020 per §18.5.1.7
    expect(r.bindings[0].default).toEqual(literal("9 5"));
    expect(r.bindings[0].piped).toEqual(literal("9|5"));
  });

  it("SUM over non-numeric values is an error → alias unbound, row kept", () => {
    const r = run(store, `SELECT (SUM(?c) AS ?total) WHERE { ?c a <${G}Concept> }`);
    expect(r.bindings).toHaveLength(1); // AggregateJoin ignores errors, row survives
    expect(r.bindings[0].total).toBeUndefined();
  });
});

describe("SPARQL GROUP BY / HAVING", () => {
  const store = makeStore();

  it("groups by a key variable and projects it", () => {
    const r = run(store, `
      SELECT ?status (COUNT(*) AS ?n)
      WHERE { ?c a <${G}Concept> . ?c <${G}status> ?status }
      GROUP BY ?status`);
    expect(r.bindings).toHaveLength(2);
    const byStatus = new Map(r.bindings.map((b) => [(b.status as { value: string }).value, Number((b.n as { value: string }).value)]));
    expect(byStatus.get("valid")).toBe(1);
    expect(byStatus.get("superseded")).toBe(1);
  });

  it("HAVING filters groups (AVG form from spec §11.3)", () => {
    const r = run(store, `
      PREFIX : <http://books.example/>
      SELECT ?org (AVG(?p) AS ?avg)
      WHERE { ?org :affiliates ?auth . ?auth :writesBook ?b . ?b :price ?p }
      GROUP BY ?org
      HAVING (AVG(?p) > 7)`);
    expect(r.bindings).toHaveLength(0); // both orgs average exactly 7
  });

  it("GROUP BY keeps zero-solution input at zero rows (no empty group with GROUP BY)", () => {
    const r = run(store, `
      SELECT ?status (COUNT(*) AS ?n)
      WHERE { ?c a <${G}Nothing> . ?c <${G}status> ?status }
      GROUP BY ?status`);
    expect(r.bindings).toHaveLength(0);
  });

  it("GROUP BY expression key with AS binds the alias into the projection (§11.2)", () => {
    const r = run(store, `
      SELECT ?first (COUNT(*) AS ?n)
      WHERE { ?c <${G}identifier> ?id }
      GROUP BY (STR(?id) AS ?first)`);
    expect(r.bindings).toHaveLength(3);
    const keys = r.bindings.map((b) => (b.first as { value: string }).value).sort();
    expect(keys).toEqual(["1", "2", "3"]);
  });

  it("unaggregated non-key variables are not leaked into group rows", () => {
    const r = run(store, `
      SELECT ?status (COUNT(*) AS ?n)
      WHERE { ?c a <${G}Concept> . ?c <${G}status> ?status }
      GROUP BY ?status`);
    for (const b of r.bindings) {
      expect(b.status).toBeDefined(); // key var in scope
      expect(b.c).toBeUndefined(); // non-key var not fabricable into the result
    }
  });

  it("unbound keys group together and the row projects with the key unbound (ListEval error key)", () => {
    const r = run(store, `
      SELECT ?status (COUNT(*) AS ?n)
      WHERE { ?c a <${G}Concept> . OPTIONAL { ?c <${G}status> ?status } }
      GROUP BY ?status`);
    // three groups: valid(1), superseded(1), and concept 3's unbound ?status as one error-key group
    expect(r.bindings).toHaveLength(3);
    const counts = r.bindings.map((b) => Number((b.n as { value: string }).value)).sort((a, b) => a - b);
    expect(counts).toEqual([1, 1, 1]);
    expect(r.bindings.filter((b) => b.status === undefined)).toHaveLength(1);
  });
});

describe("SPARQL (expr AS ?var) projection (§16.1.2)", () => {
  const store = makeStore();

  it("non-aggregate select expressions evaluate per solution like BIND", () => {
    const r = run(store, `
      SELECT ?c (STR(?id) AS ?idStr)
      WHERE { ?c <${G}identifier> ?id . FILTER (?id = "2") }`);
    expect(r.vars).toEqual(["c", "idStr"]);
    expect(r.bindings).toHaveLength(1);
    expect((r.bindings[0].idStr as { value: string }).value).toBe("2");
  });

  it("expression error leaves the alias unbound (row kept)", () => {
    const r = run(store, `
      SELECT ?c (DATATYPE(?c) AS ?dt) WHERE { ?c a <${G}Concept> }`);
    expect(r.bindings).toHaveLength(3);
    for (const b of r.bindings) expect(b.dt).toBeUndefined(); // datatype() of an IRI is a type error
  });

  it("mixes plain variables and expressions", () => {
    const r = run(store, `
      SELECT ?c (LANG(?label) AS ?lang)
      WHERE { ?c <${SKOS}prefLabel> ?label . FILTER (LANG(?label) = "en") }`);
    expect(r.vars).toEqual(["c", "lang"]);
    expect(r.bindings).toHaveLength(2);
    for (const b of r.bindings) expect((b.lang as { value: string }).value).toBe("en");
  });
});

describe("SPARQL aggregates: ORDER BY and subqueries", () => {
  const store = makeStore();

  it("ORDER BY DESC(?n) on an aggregate alias (paren form) with a secondary key", () => {
    const r = run(store, `
      PREFIX : <http://books.example/>
      SELECT ?auth (COUNT(?b) AS ?n)
      WHERE { ?auth :writesBook ?b }
      GROUP BY ?auth
      ORDER BY DESC(?n) ?auth`);
    expect(r.bindings.map((b) => (b.auth as { value: string }).value)).toEqual([
      "http://books.example/auth1",
      "http://books.example/auth2",
      "http://books.example/auth3",
    ]);
    expect(r.bindings.map((b) => Number((b.n as { value: string }).value))).toEqual([2, 1, 1]);
  });

  it("aggregates work inside a subquery joined with the outer pattern (spec §12)", () => {
    const r = run(store, `
      PREFIX : <http://books.example/>
      SELECT ?org ?total
      WHERE {
        ?org :affiliates ?any .
        {
          SELECT ?org (SUM(?p) AS ?total)
          WHERE { ?org :affiliates ?auth . ?auth :writesBook ?b . ?b :price ?p }
          GROUP BY ?org
        }
      }`);
    // outer join multiplies rows (org1 has 2 auths) but the subquery's SUM is
    // computed before the join — org1's total stays 21, never 42
    expect(r.bindings).toHaveLength(3);
    const totals = r.bindings.map((b) => Number((b.total as { value: string }).value)).sort((a, b) => a - b);
    expect(totals).toEqual([7, 21, 21]);
  });

  it("aggregate cardinality respects the solution ceiling (cost guard fires before grouping)", () => {
    const q = parseQuery(`SELECT (COUNT(*) AS ?n) WHERE { ?a ?p1 ?x . ?b ?p2 ?x } GROUP BY ?a`);
    expect(() => evaluate(store, q as never, { maxSolutions: 10 })).toThrow();
  });

  it("SELECT * with GROUP BY is a syntax error (§16.1.1)", () => {
    expect(() => parseQuery(`SELECT * WHERE { ?c a <${G}Concept> } GROUP BY ?c`)).toThrow(SparqlSyntaxError);
  });
});
