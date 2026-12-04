import { describe, expect, it } from "vitest";
import { QuadStore } from "../src/store.js";
import { iri, literal, blank } from "../src/terms.js";

const s = iri("https://example.org/x");
const type = iri("http://www.w3.org/1999/02/22-rdf-syntax-ns#type");
const cls = iri("https://www.glossarist.org/ontologies/Concept");
const label = iri("http://www.w3.org/2004/02/skos/core#prefLabel");

describe("QuadStore", () => {
  it("set semantics: duplicate inserts are no-ops", () => {
    const st = new QuadStore();
    expect(st.insert({ s, p: type, o: cls })).toBe(true);
    expect(st.insert({ s, p: type, o: cls })).toBe(false);
    expect(st.size).toBe(1);
  });
  it("matches by binding pattern with term normalization", () => {
    const st = new QuadStore();
    st.insert({ s, p: label, o: literal("measurement", "ENG") }); // lang lowercased
    const hits = st.match(undefined, label, literal("measurement", { lang: "eng" }));
    expect(hits).toHaveLength(1);
  });
  it("two-term index lookups agree with full scans", () => {
    const st = new QuadStore();
    st.insert({ s, p: type, o: cls });
    st.insert({ s, p: label, o: literal("x") });
    st.insert({ s: blank("b"), p: type, o: cls });
    expect(st.match(s, type)).toHaveLength(1);
    expect(st.match(undefined, type, cls)).toHaveLength(2);
    expect(st.match()).toHaveLength(3);
  });
  it("fully-bound match honors all three terms (regression: SPO index ignored the object)", () => {
    const st = new QuadStore();
    st.insert({ s, p: label, o: literal("valid") });
    st.insert({ s, p: label, o: literal("superseded") });
    expect(st.match(s, label, literal("valid"))).toHaveLength(1);
    expect(st.match(s, label, literal("superseded"))).toHaveLength(1);
    expect(st.match(s, label, literal("absent"))).toHaveLength(0);
  });

  it("drops a duplicate that arrives under a different subject in between (the subject-scoped check cannot see it)", () => {
    const st = new QuadStore();
    const a = iri("http://x/a"), b = iri("http://x/b"), p = iri("http://x/p"), o = literal("o");
    expect(st.insert({ s: a, p, o })).toBe(true);
    expect(st.insert({ s: b, p, o })).toBe(true);
    // Same triple as the first, but the store's current subject is now b, so
    // the insert-time check cannot see it: insert() reports true. Set
    // semantics are guaranteed by finalize(), which every reader goes through.
    expect(st.insert({ s: a, p, o })).toBe(true);
    st.match(); // finalize
    expect(st.size).toBe(2);
    expect(st.match(a, p, o)).toHaveLength(1);
    expect(st.match(b, p, o)).toHaveLength(1);
  });

  it("returns results in insertion order for every binding pattern", () => {
    const st = new QuadStore();
    const s = iri("http://x/s"), p = iri("http://x/p");
    const o1 = literal("first"), o2 = literal("second"), o3 = literal("third");
    for (const o of [o1, o2, o3]) st.insert({ s, p, o });
    const vals = (qs: { o: { value: string } }[]) => qs.map((q) => q.o.value);
    expect(vals(st.match(s, p))).toEqual(["first", "second", "third"]);
    expect(vals(st.match(s, undefined, undefined))).toEqual(["first", "second", "third"]);
    expect(vals(st.match(undefined, p, undefined))).toEqual(["first", "second", "third"]);
    expect(vals(st.match(undefined, undefined, o2))).toEqual(["second"]);
    expect(vals(st.match())).toEqual(["first", "second", "third"]);
  });

  it("single-bound lookups on a store that also carries other subjects stay exact", () => {
    const st = new QuadStore();
    const s1 = iri("http://x/s1"), s2 = iri("http://x/s2"), p = iri("http://x/p"), q = iri("http://x/q");
    st.insert({ s: s1, p, o: literal("one") });
    st.insert({ s: s2, p, o: literal("two") });
    st.insert({ s: s2, p: q, o: literal("three") });
    expect(st.match(s1, undefined, undefined)).toHaveLength(1);
    expect(st.match(s2, undefined, undefined)).toHaveLength(2);
    expect(st.match(undefined, q, undefined)).toHaveLength(1);
    expect(st.match(undefined, undefined, literal("three"))).toHaveLength(1);
    expect(st.match(iri("http://x/absent"), undefined, undefined)).toEqual([]);
    expect(st.match(undefined, undefined, literal("absent"))).toEqual([]);
  });

  it("a term bound to the same literal text with another language tag is a different term", () => {
    const st = new QuadStore();
    const s = iri("http://x/s"), p = iri("http://x/p");
    st.insert({ s, p, o: literal("quantity", { lang: "en" }) });
    st.insert({ s, p, o: literal("quantity", { lang: "fr" }) });
    expect(st.size).toBe(2);
    expect(st.match(s, p, literal("quantity", { lang: "en" }))).toHaveLength(1);
    expect(st.match(undefined, undefined, literal("quantity", { lang: "fr" }))).toHaveLength(1);
  });

  it("forEach visits every quad once in insertion order", () => {
    const st = new QuadStore();
    const s = iri("http://x/s"), p = iri("http://x/p");
    st.insert({ s, p, o: literal("a") });
    st.insert({ s, p, o: literal("b") });
    const seen: string[] = [];
    st.forEach((qq) => seen.push(qq.o.value));
    expect(seen).toEqual(["a", "b"]);
  });
});
