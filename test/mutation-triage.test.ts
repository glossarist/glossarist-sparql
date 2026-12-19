// Mutation-testing triage (glossarist-sparql#37): the behaviours the parser /
// evaluator mutation run exposed as uncovered.
//
// - keyword tokenizing is case-insensitive (spec) and the `a` shorthand stays lowercase
// - `<` and `<=` are compare operators, not the start of an IRIREF
// - boolean literals (true/false, any case) and VALUES UNDEF work
// - typed numeric comparisons and SUM type promotion cover all four numeric datatypes
// - string ordering compares same-datatype literals by value
import { describe, expect, it } from "vitest";
import { QuadStore } from "../src/store.js";
import { iri, literal, type Term } from "../src/terms.js";
import { parseQuery, tokenize } from "../src/sparql-parser.js";
import { evaluate } from "../src/sparql-evaluator.js";

const XSD = "http://www.w3.org/2001/XMLSchema#";
const P = "http://example.org/p";

type Sel = { vars: string[]; bindings: Record<string, Term>[] };
const select = (q: string, st: QuadStore) => evaluate(st, parseQuery(q) as never) as unknown as Sel;
const ids = (st: QuadStore, q: string) => select(q, st).bindings.map((b) => (b.s as { value: string }).value.split("/").pop());

function storeOf(rows: { id: string; value: string; datatype?: string }[]): QuadStore {
  const st = new QuadStore();
  for (const r of rows) {
    st.insert({ s: iri(`http://example.org/${r.id}`), p: iri(P), o: literal(r.value, r.datatype ? { datatype: r.datatype } : undefined) });
  }
  return st;
}

describe("keywords are case-insensitive", () => {
  it("lowercase select / where / filter / order by / limit", () => {
    const st = storeOf([{ id: "1", value: "a" }, { id: "2", value: "a" }, { id: "3", value: "b" }]);
    const r = select(`select ?s where { ?s <${P}> ?v . filter(?v = "a") } order by ?s limit 2`, st);
    expect(r.bindings).toHaveLength(2);
  });

  it("lowercase from / from named / optional / union / minus / bind / values", () => {
    expect(parseQuery(`select * from <http://g> where { ?s ?p ?o }`).dataset?.default).toHaveLength(1);
    expect(parseQuery(`select * from named <http://g> where { graph ?g { ?s ?p ?o } }`).dataset?.named).toHaveLength(1);
    expect(() => parseQuery(`select * where { optional { ?s ?p ?o } { ?a ?b ?c } union { ?d ?e ?f } minus { ?g ?h ?i } }`)).not.toThrow();
    expect(() => parseQuery(`select * where { ?s ?p ?o bind(?o as ?x) values ?v { "a" undef } }`)).not.toThrow();
  });

  it("lowercase ask / construct / describe and their modifiers", () => {
    expect(parseQuery(`ask where { ?s ?p ?o }`).form).toBe("ask");
    expect(parseQuery(`construct { ?s ?p ?o } where { ?s ?p ?o }`).form).toBe("construct");
    expect(parseQuery(`describe ?s where { ?s ?p ?o }`).form).toBe("describe");
  });

  it("tokenizes keywords uppercase for comparison, but keeps the `a` shorthand lowercase", () => {
    expect(tokenize("select Where filtER").map((t) => `${t.kind}:${t.text}`)).toEqual(["kw:SELECT", "kw:WHERE", "kw:FILTER"]);
    expect(tokenize("a").map((t) => t.text)).toEqual(["a"]);
    expect(tokenize("SELECT * WHERE { ?s a ?o }").find((t) => t.text === "a")).toMatchObject({ kind: "kw", text: "a" });
  });
});

describe("tokenizer: < and <= are operators, not IRIREF", () => {
  it("distinguishes the compare '<' from an IRI", () => {
    expect(tokenize(`?x < 10 <http://e.org/a>`).map((t) => `${t.kind}:${t.text}`)).toEqual([
      "var:x", "punct:<", "number:10", "iri:http://e.org/a",
    ]);
  });

  it("tokenizes <=", () => {
    expect(tokenize("?x <= 10").map((t) => `${t.kind}:${t.text}`)).toEqual(["var:x", "punct:<=", "number:10"]);
  });
});

describe("comparisons evaluate (< and <=)", () => {
  const st = storeOf([{ id: "1", value: "1" }, { id: "2", value: "2" }, { id: "3", value: "3" }]);

  it("< selects strictly lower values", () => {
    expect(ids(st, `SELECT ?s WHERE { ?s <${P}> ?o FILTER(?o < "2") }`).sort()).toEqual(["1"]);
  });

  it("<= includes the equal value", () => {
    expect(ids(st, `SELECT ?s WHERE { ?s <${P}> ?o FILTER(?o <= "2") }`).sort()).toEqual(["1", "2"]);
  });

  it("accepts an IRI on the right-hand side of <", () => {
    expect(() => parseQuery(`SELECT ?s WHERE { ?s <${P}> ?o FILTER(?o < <http://example.org/x>) }`)).not.toThrow();
  });
});

describe("boolean literals in patterns", () => {
  const st = new QuadStore();
  st.insert({ s: iri("http://e/1"), p: iri(P), o: literal("true", { datatype: `${XSD}boolean` }) });
  st.insert({ s: iri("http://e/2"), p: iri(P), o: literal("false", { datatype: `${XSD}boolean` }) });

  for (const word of ["true", "false", "TRUE", "FALSE"]) {
    it(`${word} matches the boolean literal`, () => {
      const r = select(`SELECT ?s WHERE { ?s <${P}> ${word} }`, st);
      expect(r.bindings).toHaveLength(1);
    });
  }
});

describe("VALUES UNDEF", () => {
  it("UNDEF leaves the variable unbound", () => {
    const st = new QuadStore();
    const r = select(`SELECT ?x WHERE { VALUES ?x { "a" UNDEF } }`, st);
    expect(r.bindings).toEqual([{ x: literal("a") }, {}]);
  });
});

describe("typed numeric comparisons and aggregates", () => {
  it("compares integer, decimal, float and double by numeric value", () => {
    const st = storeOf([
      { id: "i2", value: "2", datatype: `${XSD}integer` },
      { id: "d10", value: "10", datatype: `${XSD}decimal` },
      { id: "f3", value: "3.5", datatype: `${XSD}float` },
      { id: "u4", value: "4.5", datatype: `${XSD}double` },
    ]);
    const r = select(`SELECT ?s WHERE { ?s <${P}> ?o FILTER(?o < "5"^^xsd:decimal) }`, st);
    expect(r.bindings.map((b) => (b.s as { value: string }).value.split("/").pop()).sort()).toEqual(["f3", "i2", "u4"]);
  });

  it("accepts a full-IRI datatype literal too", () => {
    const st = storeOf([{ id: "1", value: "2", datatype: `${XSD}decimal` }, { id: "2", value: "10", datatype: `${XSD}decimal` }]);
    const r = select(`SELECT ?s WHERE { ?s <${P}> ?o FILTER(?o < "5"^^<${XSD}decimal>) }`, st);
    expect(r.bindings.map((b) => (b.s as { value: string }).value.split("/").pop())).toEqual(["1"]);
  });

  it("SUM promotes decimal inputs to xsd:decimal", () => {
    const st = storeOf([
      { id: "1", value: "1.5", datatype: `${XSD}decimal` },
      { id: "2", value: "2.5", datatype: `${XSD}decimal` },
    ]);
    const r = select(`SELECT (SUM(?o) AS ?sum) WHERE { ?s <${P}> ?o }`, st);
    expect(r.bindings[0].sum).toEqual(literal("4", { datatype: `${XSD}decimal` }));
  });

  it("SUM promotes float and double inputs to their level", () => {
    const f = storeOf([
      { id: "1", value: "1", datatype: `${XSD}float` },
      { id: "2", value: "2", datatype: `${XSD}float` },
    ]);
    expect(select(`SELECT (SUM(?o) AS ?sum) WHERE { ?s <${P}> ?o }`, f).bindings[0].sum).toEqual(literal("3", { datatype: `${XSD}float` }));
    const d = storeOf([
      { id: "1", value: "1", datatype: `${XSD}double` },
      { id: "2", value: "2", datatype: `${XSD}double` },
    ]);
    expect(select(`SELECT (SUM(?o) AS ?sum) WHERE { ?s <${P}> ?o }`, d).bindings[0].sum).toEqual(literal("3", { datatype: `${XSD}double` }));
  });
});
