// SPARQL v0 evaluator over the QuadStore.
// Solutions = var→Term bindings. Filters apply at group end (proper scoping).
// Guards: wall-clock deadline + query cost ceiling (solution blow-up cap).
// Aggregation (GROUP BY / HAVING / aggregates in the SELECT projection) runs
// after the BGP-level solution ceiling; property paths (alternatives,
// inverse, zero-or-more / one-or-more / zero-or-one) evaluate with ALP cycle
// protection. DESCRIBE is simple DESCRIBE (§16.2): the symmetric closure of
// each described term over the queried dataset view.
import type { Query, SelectQuery, Group, GroupElement, Expr, PathExpr, OrderItem, Dataset } from "./sparql-parser.js";
import { isVar, termKey, literal, iri, type Term, type PatternTerm, type TriplePattern, type Quad } from "./terms.js";

export class SparqlTimeoutError extends Error {}
export class SparqlCostError extends Error {}

export type Solution = Record<string, Term>;
export interface EvalOptions { deadlineMs?: number; maxSolutions?: number }

const MAX_SOLUTIONS_DEFAULT = 100_000;
// codeql[js/incomplete-hostname-regexp] Plain IRI string constant, never used as a RegExp.
const XSD = "http://www.w3.org/2001/XMLSchema#";

type StorableQuad = Quad & { g?: Term };
type Store = { match(s?: Term, p?: Term, o?: Term, g?: Term): StorableQuad[]; graphs?(): Term[] };
/** A scoped view over the store: the whole corpus, one named graph, or a FROM
 * selection. Structurally a Store, so it threads through every evaluator
 * function unchanged. */
type View = Store;

class EvalCtx {
  constructor(readonly deadline: number, readonly maxSolutions: number) {}
  check(count: number): void {
    if (Date.now() > this.deadline) throw new SparqlTimeoutError("query exceeded wall-clock deadline");
    if (count > this.maxSolutions) throw new SparqlCostError("query exceeded solution ceiling");
  }
}

function substitute(patternTerm: PatternTerm, solution: Solution): Term | null {
  if (isVar(patternTerm)) return solution[patternTerm.name] ?? null;
  return patternTerm;
}

function compatible(a: Solution, b: Record<string, Term | null>): boolean {
  for (const k of Object.keys(b)) {
    const bv = b[k];
    const av = a[k];
    if (av === undefined || bv === null) continue;
    if (termKey(av) !== termKey(bv)) return false;
  }
  return true;
}

function merge(a: Solution, b: Solution): Solution {
  return { ...a, ...b };
}

/** SPARQL join: merge solution pairs whose shared variables agree.
 * Hash join over the common variable names; solutions with an unbound shared
 * variable are compatible with everything, so they bypass the bucket lookup
 * (inner) or match all buckets (outer). */
function hashJoin(outer: Solution[], inner: Solution[], ctx: EvalCtx): Solution[] {
  if (outer.length === 0 || inner.length === 0) return [];
  const outerVars = new Set<string>(), innerVars = new Set<string>();
  for (const s of outer) for (const k of Object.keys(s)) outerVars.add(k);
  for (const s of inner) for (const k of Object.keys(s)) innerVars.add(k);
  const shared = [...innerVars].filter((v) => outerVars.has(v));
  const out: Solution[] = [];
  if (shared.length === 0) {
    for (const a of outer) for (const b of inner) { out.push(merge(a, b)); ctx.check(out.length); }
    return out;
  }
  const buckets = new Map<string, Solution[]>();
  const wildcards: Solution[] = [];
  for (const b of inner) {
    const parts: string[] = [];
    let fullyBound = true;
    for (const v of shared) { const t = b[v]; if (t === undefined) { fullyBound = false; break; } parts.push(termKey(t)); }
    if (fullyBound) { const k = parts.join("|"); const arr = buckets.get(k); if (arr) arr.push(b); else buckets.set(k, [b]); }
    else wildcards.push(b);
  }
  for (const a of outer) {
    const parts: string[] = [];
    let fullyBound = true;
    for (const v of shared) { const t = a[v]; if (t === undefined) { fullyBound = false; break; } parts.push(termKey(t)); }
    const matches = fullyBound ? buckets.get(parts.join("|")) ?? [] : inner; // unbound outer var joins with everything
    for (const b of matches) { out.push(merge(a, b)); ctx.check(out.length); }
    for (const b of wildcards) { out.push(merge(a, b)); ctx.check(out.length); }
  }
  return out;
}

/** Restrict each solution to the projected variables (subquery visibility). */
function projectSolutions(solutions: Solution[], vars: string[] | null): Solution[] {
  if (!vars) return solutions;
  return solutions.map((solution) => {
    const projected: Solution = {};
    for (const v of vars) { const t = solution[v]; if (t !== undefined) projected[v] = t; }
    return projected;
  });
}

/** SPARQL 1.1 set difference: μ survives iff no μ' in the right side is both
 * compatible with μ and shares at least one domain variable with μ. */
function evalMinus(left: Solution[], right: Solution[]): Solution[] {
  return left.filter((mu) => !right.some((mu2) => sharesDomain(mu, mu2) && compatible(mu, mu2)));
}

function sharesDomain(a: Solution, b: Solution): boolean {
  for (const k of Object.keys(a)) if (b[k] !== undefined) return true;
  return false;
}

function evalBgp(store: Store, triples: TriplePattern[], input: Solution[], ctx: EvalCtx): Solution[] {
  let solutions = input;
  for (const tp of triples) {
    const next: Solution[] = [];
    for (const solution of solutions) {
      const s = substitute(tp.s, solution);
      const p = substitute(tp.p, solution);
      const o = substitute(tp.o, solution);
      for (const quad of store.match(s ?? undefined, p ?? undefined, o ?? undefined)) {
        const extended = { ...solution };
        if (s === null && isVar(tp.s)) extended[(tp.s as { name: string }).name] = quad.s;
        if (p === null && isVar(tp.p)) extended[(tp.p as { name: string }).name] = quad.p;
        if (o === null && isVar(tp.o)) extended[(tp.o as { name: string }).name] = quad.o;
        next.push(extended);
        ctx.check(next.length);
      }
    }
    solutions = next;
  }
  return solutions;
}

/** A view scoped to one named graph, or to the FROM NAMED set when given. */
function graphView(store: View, g: Term | null, dataset: Dataset | undefined): View {
  const named = dataset?.named?.length ? dataset.named : null;
  const gval = g?.value ?? null;
  return {
    match(s?, p?, o?) {
      const quads = store.match(s, p, o, g ?? undefined);
      if (!named || !gval) return named && !gval ? [] : quads; // empty named scope matches nothing
      return quads.filter((q) => q.g !== undefined && q.g.value === gval);
    },
  };
}

/** A view scoped by the dataset clause: FROM restricts the default view to the
 * union of the listed graphs; FROM NAMED scopes GRAPH (and empties the default
 * view when no FROM is given, per SPARQL 1.1). Without a clause, the default
 * view is the union of all graphs (documented union-default deviation). */
function datasetView(store: View, dataset: Dataset | undefined): View {
  if (!dataset) return store;
  const fromSet = dataset.default.length ? new Set(dataset.default.map((t) => t.value)) : null;
  const namedSet = dataset.named.length ? new Set(dataset.named.map((t) => t.value)) : null;
  return {
    match(s?, p?, o?, g?) {
      // FROM NAMED without FROM: the default graph is empty; GRAPH still runs.
      if (namedSet && !fromSet && g === undefined) return [];
      const quads = store.match(s, p, o, g);
      if (!fromSet) return quads;
      return quads.filter((q) => q.g !== undefined && fromSet.has(q.g.value));
    },
    graphs() {
      const names = store.graphs?.() ?? [];
      return namedSet ? names.filter((t) => namedSet.has(t.value)) : names;
    },
  };
}

function evalGroup(group: Group, store: View, input: Solution[], ctx: EvalCtx, dataset: Dataset | undefined): Solution[] {
  let solutions = input;
  const filters: Expr[] = [];
  for (const element of group) {
    if (element.type === "filter") { filters.push(element.expr); continue; }
    if (element.type === "graph") {
      // GRAPH (VarOrIri) GroupGraphPattern: scope the group to one named graph;
      // a variable name binds the graph IRI per solution. The enumeration set
      // is FROM NAMED when given, otherwise every named graph in the store.
      const name = element.name;
      const names = dataset?.named?.length ? dataset.named : (store.graphs?.() ?? []);
      if (isVar(name)) {
        const next: Solution[] = [];
        for (const gname of names) {
          const gv = graphView(store, gname, dataset);
          const seeded = solutions.map((solution) => ({ ...solution, [name.name]: gname } as Solution));
          next.push(...evalGroup(element.group, gv, seeded, ctx, dataset));
          ctx.check(next.length);
        }
        solutions = next;
        continue;
      }
      const gv = graphView(store, name, dataset);
      solutions = evalGroup(element.group, gv, solutions, ctx, dataset);
      continue;
    }
    if (element.type === "bgp") {
      solutions = evalBgp(store, element.triples, solutions, ctx);
      continue;
    }
    if (element.type === "path") {
      solutions = evalPathPattern(store, element, solutions, ctx);
      continue;
    }
    if (element.type === "optional") {
      const inner = element.group;
      const next: Solution[] = [];
      for (const solution of solutions) {
        const extended = evalGroup(inner, store, [solution], ctx, dataset);
        if (extended.length > 0) next.push(...extended);
        else next.push(solution);
        ctx.check(next.length);
      }
      solutions = next;
      continue;
    }
    if (element.type === "subselect") {
      // A subquery is evaluated bottom-up against the store with the outer
      // deadline and cost ceiling, then hash-joined on the shared variables.
      // Its own dataset clause scopes it (a subquery does not inherit FROM).
      const view = datasetView(store, element.query.dataset);
      const inner = evalSelectPipeline(element.query, view, ctx);
      solutions = hashJoin(solutions, projectSolutions(inner.solutions, projectionNames(element.query)), ctx);
      continue;
    }
    if (element.type === "bind") {
      const next: Solution[] = [];
      for (const solution of solutions) {
        let value: Term | null = null;
        try { value = evalExpr(element.expr, solution, store, ctx); } catch { value = null; } // expression error → variable stays unbound
        next.push(value ? { ...solution, [element.name]: value } : solution);
        ctx.check(next.length);
      }
      solutions = next;
      continue;
    }
    if (element.type === "minus") {
      // MINUS is evaluated bottom-up (independently of the outer bindings),
      // then subtracted per the SPARQL 1.1 compatibility rules.
      const right = evalGroup(element.group, store, [{}], ctx, dataset);
      solutions = evalMinus(solutions, right);
      continue;
    }
    if (element.type === "union") {
      const next: Solution[] = [];
      for (const branch of element.groups) next.push(...evalGroup(branch, store, solutions, ctx, dataset));
      ctx.check(next.length);
      solutions = next;
      continue;
    }
    if (element.type === "values") {
      const next: Solution[] = [];
      for (const solution of solutions) {
        for (const binding of element.bindings) {
          if (compatible(solution, binding)) {
          const merged: Solution = { ...solution };
          for (const k of Object.keys(binding)) { const v = binding[k]; if (v !== null) merged[k] = v; }
          next.push(merged);
        }
        }
        ctx.check(next.length);
      }
      solutions = next;
    }
  }
  // filters apply at group end, over the group's final solutions
  if (filters.length > 0 && solutions.length > 0) {
    solutions = solutions.filter((solution) => filters.every((f) => effectiveBoolean(evalExpr(f, solution, store, ctx))));
    ctx.check(solutions.length);
  }
  return solutions;
}

function evalExpr(expr: Expr, solution: Solution, store: Store, ctx: EvalCtx): Term | null {
  switch (expr.type) {
    case "term": {
      if (isVar(expr.term)) return solution[expr.term.name] ?? null;
      return expr.term;
    }
    case "not": return effectiveBoolean(evalExpr(expr.inner, solution, store, ctx)) ? null : literal("true", { datatype: "http://www.w3.org/2001/XMLSchema#boolean" });
    case "and": {
      const l = effectiveBoolean(evalExpr(expr.left, solution, store, ctx));
      // error semantics simplified: false dominates
      if (l === false) return literal("false", { datatype: "http://www.w3.org/2001/XMLSchema#boolean" });
      const r = effectiveBoolean(evalExpr(expr.right, solution, store, ctx));
      if (r === false) return literal("false", { datatype: "http://www.w3.org/2001/XMLSchema#boolean" });
      if (l === true && r === true) return literal("true", { datatype: "http://www.w3.org/2001/XMLSchema#boolean" });
      return null;
    }
    case "or": {
      const l = effectiveBoolean(evalExpr(expr.left, solution, store, ctx));
      if (l === true) return literal("true", { datatype: "http://www.w3.org/2001/XMLSchema#boolean" });
      const r = effectiveBoolean(evalExpr(expr.right, solution, store, ctx));
      if (r === true) return literal("true", { datatype: "http://www.w3.org/2001/XMLSchema#boolean" });
      if (l === false && r === false) return literal("false", { datatype: "http://www.w3.org/2001/XMLSchema#boolean" });
      return null;
    }
    case "compare": {
      const l = evalExpr(expr.left, solution, store, ctx);
      const r = evalExpr(expr.right, solution, store, ctx);
      if (!l || !r) return null;
      const cmp = compareTerms(l, r);
      if (cmp === null) return null;
      const ok = expr.op === "=" ? cmp === 0 : expr.op === "!=" ? cmp !== 0 : expr.op === "<" ? cmp < 0 : expr.op === "<=" ? cmp <= 0 : expr.op === ">" ? cmp > 0 : cmp >= 0;
      return ok ? literal("true", { datatype: "http://www.w3.org/2001/XMLSchema#boolean" }) : literal("false", { datatype: "http://www.w3.org/2001/XMLSchema#boolean" });
    }
    case "exists": {
      // Evaluate the pattern against the store with the current solution
      // substituted in; the row is kept iff the pattern matches (negated for
      // NOT EXISTS). Inner variables are scoped to the EXISTS pattern.
      const found = evalGroup(expr.pattern, store, [solution], ctx, undefined).length > 0;
      const truth = found !== expr.negated;
      return truth ? literal("true", { datatype: `${XSD}boolean` }) : literal("false", { datatype: `${XSD}boolean` });
    }
    case "aggregate":
      // Aggregates only evaluate inside the grouping phase (§18.2.4.1 lowers
      // them to precomputed variables); anywhere else is a query error.
      throw new Error("aggregate used outside a grouping context");
    case "call": {
      switch (expr.name) {
        case "bound": {
          const arg = expr.args[0];
          if (arg.type !== "term" || !isVar(arg.term)) throw new Error("BOUND requires a variable");
          return solution[arg.term.name] !== undefined ? literal("true", { datatype: "http://www.w3.org/2001/XMLSchema#boolean" }) : literal("false", { datatype: "http://www.w3.org/2001/XMLSchema#boolean" });
        }
        case "lang": {
          const t = evalExpr(expr.args[0], solution, store, ctx);
          if (!t || t.kind !== "literal") return null;
          return literal(t.lang ?? "");
        }
        case "datatype": {
          const t = evalExpr(expr.args[0], solution, store, ctx);
          if (!t || t.kind !== "literal") return null;
          const XSD = "http://www.w3.org/2001/XMLSchema#";
          const RL = "http://www.w3.org/1999/02/22-rdf-syntax-ns#langString";
          return iri(t.lang ? RL : (t.datatype ?? `${XSD}string`));
        }
        case "str": {
          const t = evalExpr(expr.args[0], solution, store, ctx);
          if (!t) return null;
          if (t.kind === "literal") return literal(t.value);
          if (t.kind === "iri") return literal(t.value);
          return null;
        }
        case "regex": {
          const text = evalExpr(expr.args[0], solution, store, ctx);
          const pattern = evalExpr(expr.args[1], solution, store, ctx);
          if (!text || !pattern || text.kind !== "literal" || pattern.kind !== "literal") return null;
          if (pattern.value.length > 256) throw new Error("regex pattern too long"); // ReDoS surface guard
          const flags = expr.args[2] ? (evalExpr(expr.args[2], solution, store, ctx) as Term | null)?.value ?? "" : "";
          if (!/^[imsux]*$/.test(flags)) throw new Error("unsupported regex flags");
          return new RegExp(pattern.value, flags).test(text.value)
            ? literal("true", { datatype: "http://www.w3.org/2001/XMLSchema#boolean" })
            : literal("false", { datatype: "http://www.w3.org/2001/XMLSchema#boolean" });
        }
      }
    }
  }
}

function numericValue(t: Term): number | null {
  if (t.kind !== "literal") return null;
  const dt = t.datatype;
  const numeric = dt === "http://www.w3.org/2001/XMLSchema#integer" || dt === "http://www.w3.org/2001/XMLSchema#decimal" || dt === "http://www.w3.org/2001/XMLSchema#double" || dt === "http://www.w3.org/2001/XMLSchema#float" || dt === undefined && /^\s*[-+]?\d+(\.\d+)?\s*$/.test(t.value) === false ? null : Number(t.value);
  if (numeric !== null && !Number.isNaN(numeric)) return numeric;
  return dt === undefined && Number.isNaN(Number(t.value)) ? null : Number.isNaN(Number(t.value)) ? null : Number(t.value);
}

function compareTerms(a: Term, b: Term): number | null {
  const an = numericValue(a), bn = numericValue(b);
  if (an !== null && bn !== null) return an < bn ? -1 : an > bn ? 1 : 0;
  if (a.kind === "literal" && b.kind === "literal") {
    if ((a.lang ?? "") !== (b.lang ?? "")) return null;
    const ad = a.datatype ?? "http://www.w3.org/2001/XMLSchema#string";
    const bd = b.datatype ?? "http://www.w3.org/2001/XMLSchema#string";
    if (ad !== bd) return null;
    return a.value < b.value ? -1 : a.value > b.value ? 1 : 0;
  }
  if (a.kind !== "literal" && b.kind !== "literal") {
    const ka = termKey(a), kb = termKey(b);
    return ka === kb ? 0 : ka < kb ? -1 : 1;
  }
  return null;
}

function effectiveBoolean(term: Term | null): boolean | null {
  if (!term || term.kind !== "literal") return null;
  const XSD = "http://www.w3.org/2001/XMLSchema#";
  const dt = term.datatype ?? `${XSD}string`;
  if (dt === `${XSD}boolean`) return term.value === "true";
  if (dt === `${XSD}string` && !term.lang) return term.value.length > 0;
  if ((dt === `${XSD}integer` || dt === `${XSD}decimal` || dt === `${XSD}double`)) return Number(term.value) !== 0 && !Number.isNaN(Number(term.value));
  return null; // type error
}

/** Full select pipeline: WHERE group, aggregation (when present), ORDER BY,
 * DISTINCT, OFFSET, LIMIT. Used by the top-level SELECT form and by
 * in-group subqueries. */
function evalSelectPipeline(query: SelectQuery, store: Store, ctx: EvalCtx): { solutions: Solution[]; allVars: string[] } {
  const view = datasetView(store, query.dataset);
  let solutions = evalGroup(query.where, view, [{}], ctx, query.dataset);
  const allVars = collectVars(query.where);

  // Aggregation (GROUP BY, or the implicit single group when aggregates
  // appear in SELECT/HAVING/ORDER BY) runs after the solution ceiling: the
  // guard fires on BGP cardinality before any grouping work happens.
  const aggregateQuery = hasAggregation(query);
  if (aggregateQuery) solutions = evalAggregatePhase(query, solutions, store, ctx);
  else if (query.selectExprs.length > 0) {
    // Non-aggregate SELECT expressions extend each solution (§18.2.4.4,
    // Extend); scoping is immediate, so later expressions see earlier aliases.
    solutions = solutions.map((solution) => {
      const ext = { ...solution };
      for (const se of query.selectExprs) {
        try { const v = evalExpr(se.expr, ext, store, ctx); if (v !== null) ext[se.name] = v; } catch { /* error → unbound */ }
      }
      return ext;
    });
  }

  // ORDER BY runs over group rows, so SELECT-expression aliases are in scope
  // (§18.2.5.1: ordering precedes projection). Aggregate-bearing order
  // expressions were precomputed into hidden __ordN bindings per group.
  const precomputed = query.order.map((item) => item.kind === "expr" && aggregateQuery && containsAggregate(item.expr));
  if (query.order.length > 0) {
    solutions = [...solutions].sort((a, b) => {
      for (let i = 0; i < query.order.length; i++) {
        const item: OrderItem = query.order[i];
        const ta = orderTerm(item, a, i, precomputed[i], store, ctx);
        const tb = orderTerm(item, b, i, precomputed[i], store, ctx);
        if (ta === undefined && tb === undefined) continue;
        if (ta === undefined) return 1; // unbound sorts last
        if (tb === undefined) return -1;
        const cmp = compareTerms(ta, tb) ?? compareStrings(termKey(ta), termKey(tb));
        if (cmp !== 0) return item.desc ? -cmp : cmp;
      }
      return 0;
    });
  }

  if (query.distinct) {
    const names = projectionNames(query) ?? allVars;
    const distinctKeys = new Set<string>();
    const deduped: Solution[] = [];
    for (const solution of solutions) {
      const key = names.map((v) => (solution[v] ? termKey(solution[v]) : "")).join("|");
      if (distinctKeys.has(key)) continue;
      distinctKeys.add(key);
      deduped.push(solution);
    }
    solutions = deduped;
  }

  if (aggregateQuery) solutions = solutions.map(stripHidden);
  if (query.offset > 0) solutions = solutions.slice(query.offset);
  if (query.limit !== null) solutions = solutions.slice(0, query.limit);
  return { solutions, allVars };
}

function orderTerm(item: OrderItem, solution: Solution, index: number, precomputed: boolean, store: Store, ctx: EvalCtx): Term | undefined {
  if (item.kind === "var") return solution[item.name];
  if (precomputed) return solution[`__ord${index}`];
  try { return evalExpr(item.expr, solution, store, ctx) ?? undefined; } catch { return undefined; }
}

function stripHidden(solution: Solution): Solution {
  const out: Solution = {};
  for (const k of Object.keys(solution)) if (!k.startsWith("__")) out[k] = solution[k];
  return out;
}

// ---- public entry ----------------------------------------------------------

export interface SelectResult { vars: string[]; bindings: Solution[] }
export interface ConstructResult { quads: Quad[] }
/** Graph result of DESCRIBE — the same CONSTRUCT-like shape, so the endpoint's
 * graph serialization path (turtle) applies unchanged. */
export interface DescribeResult { quads: Quad[] }

export function evaluate(store: { match(s?: Term, p?: Term, o?: Term): Quad[]; size: number }, query: Query, opts: EvalOptions = {}): SelectResult | boolean | ConstructResult | DescribeResult {
  const ctx = new EvalCtx(opts.deadlineMs ?? Date.now() + 5_000, opts.maxSolutions ?? MAX_SOLUTIONS_DEFAULT);
  const input: Solution[] = [{}];
  const view = datasetView(store, query.dataset);
  const dsc = query.dataset;

  if (query.form === "ask") {
    const solutions = evalGroup(query.where, view, input, ctx, dsc);
    return solutions.length > 0;
  }

  if (query.form === "construct") {
    const solutions = evalGroup(query.where, view, input, ctx, dsc);
    const quads: Quad[] = [];
    const seen = new Set<string>();
    for (const solution of solutions) {
      for (const tp of query.template) {
        const s = substitute(tp.s, solution);
        const p = substitute(tp.p, solution);
        const o = substitute(tp.o, solution);
        if (!s || !p || !o || isVar(s) || isVar(p) || isVar(o)) continue; // unbound → triple dropped
        const quad = { s, p, o };
        const key = `${termKey(s)}|${termKey(p)}|${termKey(o)}`;
        if (seen.has(key)) continue;
        seen.add(key);
        quads.push(quad);
      }
      ctx.check(quads.length);
    }
    return { quads };
  }

  if (query.form === "describe") {
    // Simple DESCRIBE (SPARQL 1.1 §16.2) over the queried dataset view: with a
    // WHERE clause it is evaluated first and the described terms are the
    // distinct values of the described variables (plus any IRIs given
    // verbatim); without one, only the verbatim IRIs. The result is the
    // symmetric closure of each term — every triple where it is the subject
    // plus every triple where it is the object. Unknown resources honestly
    // yield an empty graph. A FROM clause scopes the closure as well as the
    // WHERE clause; FROM NAMED alone leaves the default view empty.
    const solutions = query.where ? evalGroup(query.where, view, input, ctx, dsc) : input;
    const described = new Map<string, Term>();
    for (const solution of solutions) {
      const terms = query.terms === null
        ? Object.values(solution) // DESCRIBE *: every bound value
        : query.terms.map((pt) => (isVar(pt) ? solution[pt.name] ?? null : pt));
      for (const t of terms) if (t) described.set(termKey(t), t);
      ctx.check(described.size);
    }
    const quads: Quad[] = [];
    const seen = new Set<string>();
    for (const t of described.values()) {
      for (const q of [...view.match(t, undefined, undefined), ...view.match(undefined, undefined, t)]) {
        const key = `${termKey(q.s)}|${termKey(q.p)}|${termKey(q.o)}`;
        if (seen.has(key)) continue; // a triple matching on both sides is emitted once
        seen.add(key);
        quads.push(q);
      }
      ctx.check(quads.length);
    }
    return { quads };
  }

  const { solutions, allVars } = evalSelectPipeline(query, store, ctx);

  // Reported vars follow the SELECT clause order: plain variables first (only
  // those visible in the pattern), then the (expr AS ?var) aliases, which are
  // always reported even when a group left them unbound.
  const names = projectionNames(query);
  return {
    vars: names === null ? allVars : [...names.filter((v) => allVars.includes(v)), ...query.selectExprs.map((e) => e.name)],
    bindings: solutions,
  };
}

function compareStrings(a: string, b: string): number { return a < b ? -1 : a > b ? 1 : 0; }

// ---- aggregation (SPARQL 1.1 §11, §18.5.1) ---------------------------------

type AggregateExpr = Extract<Expr, { type: "aggregate" }>;
interface LoweredAgg { node: AggregateExpr; name: string }
/** Per-group evaluation context: key bindings (exact), the group members, and
 * evalRow used for non-aggregate expressions — group keys resolve exactly,
 * other member variables read like Sample() over the group (§18.2.4.1). */
interface AggGroup { keyBindings: Solution; members: Solution[] }

function projectionNames(query: SelectQuery): string[] | null {
  if (query.vars === null) return null;
  return [...query.vars, ...query.selectExprs.map((e) => e.name)];
}

function containsAggregate(expr: Expr): boolean {
  switch (expr.type) {
    case "aggregate": return true;
    case "or": case "and": return containsAggregate(expr.left) || containsAggregate(expr.right);
    case "not": return containsAggregate(expr.inner);
    case "compare": return containsAggregate(expr.left) || containsAggregate(expr.right);
    case "call": return expr.args.some(containsAggregate);
    case "exists": case "term": return false;
  }
}

function hasAggregation(query: SelectQuery): boolean {
  if (query.groupBy.length > 0) return true;
  if (query.selectExprs.some((se) => containsAggregate(se.expr))) return true;
  if (query.having.some(containsAggregate)) return true;
  return query.order.some((o) => o.kind === "expr" && containsAggregate(o.expr));
}

/** Replaces every aggregate in the expression with a hidden variable reference
 * (§18.2.4.1 "Replace R(...) with agg_i"), collecting them for per-group
 * computation. */
function lowerAggregates(expr: Expr, sink: LoweredAgg[]): Expr {
  switch (expr.type) {
    case "aggregate": {
      const name = `__agg${sink.length}`;
      sink.push({ node: expr, name });
      return { type: "term", term: { kind: "var", name } };
    }
    case "or": case "and": return { type: expr.type, left: lowerAggregates(expr.left, sink), right: lowerAggregates(expr.right, sink) };
    case "not": return { type: "not", inner: lowerAggregates(expr.inner, sink) };
    case "compare": return { type: "compare", op: expr.op, left: lowerAggregates(expr.left, sink), right: lowerAggregates(expr.right, sink) };
    case "call": return { type: "call", name: expr.name, args: expr.args.map((a) => lowerAggregates(a, sink)) };
    case "exists": case "term": return expr;
  }
}

/** Grouping + HAVING + per-group aggregate projection (§18.2.4.1-§18.2.4.2).
 * Without GROUP BY the whole solution multiset forms one implicit group —
 * even an empty one (§11: "a single group"), so COUNT over no solutions
 * yields one row with 0. */
function evalAggregatePhase(query: SelectQuery, solutions: Solution[], store: Store, ctx: EvalCtx): Solution[] {
  // 1. Grouping: the key is the evaluated GROUP BY condition list; ListEval
  // errors (unbound expressions) group together under one key.
  const groups = new Map<string, AggGroup>();
  if (query.groupBy.length === 0) {
    groups.set("", { keyBindings: {}, members: solutions });
  } else {
    for (const mu of solutions) {
      const parts: string[] = [];
      const keyBindings: Solution = {};
      for (const cond of query.groupBy) {
        let value: Term | null = null;
        try { value = evalExpr(cond.expr, mu, store, ctx); } catch { value = null; }
        if (value === null) {
          parts.push("\u0000unbound"); // distinct from any termKey
        } else {
          parts.push(termKey(value));
          if (cond.as) keyBindings[cond.as] = value;
          if (cond.expr.type === "term" && isVar(cond.expr.term)) keyBindings[cond.expr.term.name] = value;
        }
      }
      const key = parts.join("|");
      const g = groups.get(key);
      if (g) g.members.push(mu);
      else groups.set(key, { keyBindings, members: [mu] });
      ctx.check(groups.size);
    }
  }

  // 2. Lowering: aggregates in SELECT/HAVING/ORDER expressions become hidden
  // variables computed once per group.
  const sink: LoweredAgg[] = [];
  const loweredSelect = query.selectExprs.map((se) => ({ name: se.name, expr: lowerAggregates(se.expr, sink) }));
  const loweredHaving = query.having.map((h) => lowerAggregates(h, sink));
  const loweredOrder = query.order.map((o) => (o.kind === "expr" ? { ...o, expr: lowerAggregates(o.expr, sink) } : o));

  // 3. Per-group evaluation: HAVING first (SELECT aliases are not visible to
  // it), then the projected aliases.
  const rows: Solution[] = [];
  for (const g of groups.values()) {
    const hidden: Solution = {};
    for (const a of sink) {
      try { const v = evalAggregateFn(a.node, g.members, store, ctx); if (v !== null) hidden[a.name] = v; } catch { /* error → var unbound */ }
    }
    // non-aggregate variables: keys exactly, other members à la Sample()
    const evalRow: Solution = { ...(g.members[0] ?? {}), ...g.keyBindings, ...hidden };
    let keep = true;
    for (const h of loweredHaving) {
      try {
        if (effectiveBoolean(evalExpr(h, evalRow, store, ctx)) !== true) { keep = false; break; }
      } catch { keep = false; break; }
    }
    if (!keep) continue;
    const row: Solution = { ...g.keyBindings };
    for (const { name, expr } of loweredSelect) {
      try { const v = evalExpr(expr, evalRow, store, ctx); if (v !== null) row[name] = v; } catch { /* alias unbound */ }
    }
    for (let i = 0; i < loweredOrder.length; i++) {
      const o = loweredOrder[i];
      if (o.kind === "expr" && containsAggregate(o.expr)) {
        try { const v = evalExpr(o.expr, evalRow, store, ctx); if (v !== null) row[`__ord${i}`] = v; } catch { /* unbound */ }
      }
    }
    rows.push(row);
    ctx.check(rows.length);
  }
  return rows;
}

/** Set functions over one group's solutions (§18.5.1). Errors return null →
 * the alias stays unbound (AggregateJoin ignores errors). */
function evalAggregateFn(node: AggregateExpr, members: Solution[], store: Store, ctx: EvalCtx): Term | null {
  if (node.arg === null) { // COUNT(*): cardinality of the group (§18.5.1 special case)
    if (!node.distinct) return intLiteral(members.length);
    const seen = new Set<string>();
    for (const mu of members) seen.add(solutionKey(mu));
    return intLiteral(seen.size);
  }
  // Per-solution argument evaluation; unbound and error values are skipped.
  const values: Term[] = [];
  const seen = node.distinct ? new Set<string>() : null;
  for (const mu of members) {
    let v: Term | null = null;
    try { v = evalExpr(node.arg, mu, store, ctx); } catch { v = null; }
    if (v === null) continue;
    const k = termKey(v);
    if (seen) { if (seen.has(k)) continue; seen.add(k); }
    values.push(v);
  }
  switch (node.func) {
    case "count":
      return intLiteral(values.length);
    case "sum": {
      // Sum(S) = "0"^^xsd:integer when empty; type promotion per op:numeric-add
      let sum = 0, level = 0;
      for (const v of values) {
        const n = numericOperand(v);
        if (n === null) return null;
        sum += n;
        level = Math.max(level, numericLevel(v));
      }
      return numericLiteral(sum, level);
    }
    case "avg": {
      // Avg(M) = "0"^^xsd:integer where Count(M) = 0; Sum(M)/Count(M) otherwise.
      // Integer/integer division promotes to xsd:decimal (op:numeric-divide).
      if (values.length === 0) return literal("0", { datatype: `${XSD}integer` });
      let sum = 0, level = 0;
      for (const v of values) {
        const n = numericOperand(v);
        if (n === null) return null;
        sum += n;
        level = Math.max(level, numericLevel(v));
      }
      return numericLiteral(sum / values.length, Math.max(level, 1));
    }
    case "min": case "max": {
      // Min({}) = error; ordered per the ORDER BY ordering; unordered pairs error.
      if (values.length === 0) return null;
      let best: Term | null = null;
      for (const v of values) {
        if (best === null) { best = v; continue; }
        const cmp = compareTerms(v, best);
        if (cmp === null) return null;
        if (node.func === "min" ? cmp < 0 : cmp > 0) best = v;
      }
      return best;
    }
    case "sample":
      return values[0] ?? null; // Sample({}) = error
    case "group_concat": {
      // GroupConcat(S, sep) = "" where |S| = 0; default separator U+0020.
      let out = "";
      for (const v of values) {
        if (v.kind !== "literal") return null; // CONCAT over a non-literal is an error
        out += out.length === 0 ? v.value : node.separator + v.value;
      }
      return literal(out);
    }
  }
}

function solutionKey(mu: Solution): string {
  return Object.keys(mu).sort().map((k) => `${k}=${termKey(mu[k])}`).join("|");
}

const NUMERIC_LEVELS: Record<string, number> = {
  [`${XSD}integer`]: 0, [`${XSD}decimal`]: 1, [`${XSD}float`]: 2, [`${XSD}double`]: 3,
};

/** Strict numeric operand per §17.1: numeric datatypes only (plain literals
 * are NOT numbers). */
function numericOperand(t: Term): number | null {
  if (t.kind !== "literal" || t.lang) return null;
  if (NUMERIC_LEVELS[t.datatype ?? ""] === undefined) return null;
  const n = Number(t.value);
  return Number.isNaN(n) ? null : n;
}

function numericLevel(t: Term): number {
  return t.kind === "literal" ? NUMERIC_LEVELS[t.datatype ?? ""] ?? 0 : 0;
}

function numericLiteral(n: number, level: number): Term {
  const dt = level >= 3 ? "double" : level === 2 ? "float" : level === 1 ? "decimal" : "integer";
  return literal(String(n), { datatype: `${XSD}${dt}` });
}

function intLiteral(n: number): Term {
  return literal(String(n), { datatype: `${XSD}integer` });
}

// ---- property paths (SPARQL 1.1 §9, §18.4) ---------------------------------

/** Evaluates a path element: plain IRI (single match) or a composed path
 * expression (alternatives §18.4 Union semantics, inverse, ZeroOrMorePath /
 * OneOrMorePath / ZeroOrOnePath with ALP cycle protection). */
function evalPathPattern(store: Store, el: Extract<GroupElement, { type: "path" }>, input: Solution[], ctx: EvalCtx): Solution[] {
  const out: Solution[] = [];
  for (const solution of input) {
    const s = substitute(el.s, solution);
    const o = substitute(el.o, solution);
    const sName = isVar(el.s) ? el.s.name : null;
    const oName = isVar(el.o) ? el.o.name : null;
    if (s !== null && o === null) {
      for (const n of evalPathNodes(store, el.path, s)) {
        out.push({ ...solution, [oName as string]: n });
        ctx.check(out.length);
      }
    } else if (s === null && o !== null) {
      for (const n of evalPathNodesBackward(store, el.path, o)) {
        out.push({ ...solution, [sName as string]: n });
        ctx.check(out.length);
      }
    } else if (s !== null && o !== null) {
      // existence test — zero-length steps fall out of evalPathNodes per form
      if (evalPathNodes(store, el.path, s).some((n) => termKey(n) === termKey(o))) {
        out.push({ ...solution });
        ctx.check(out.length);
      }
    } else {
      // both unbound: every distinct node pair connected by the path
      for (const t of graphNodes(store)) {
        for (const n of evalPathNodes(store, el.path, t)) {
          out.push({ ...solution, [sName as string]: t, [oName as string]: n });
          ctx.check(out.length);
        }
      }
    }
  }
  return out;
}

/** eval(x, path): the set of nodes y with (x, path, y) — §18.4, set semantics
 * (each distinct node once). Doubles as the single-step function of the ALP
 * closures below, so any composed form nests inside any other. */
function evalPathNodes(store: Store, path: PathExpr, x: Term): Term[] {
  switch (path.type) {
    case "iri":
      return store.match(x, path.iri, undefined).map((q) => q.o);
    case "inverse":
      return evalPathNodesBackward(store, path.inner, x);
    case "alt": {
      const out: Term[] = [];
      const seen = new Set<string>();
      for (const opt of path.options) {
        for (const t of evalPathNodes(store, opt, x)) {
          const k = termKey(t);
          if (!seen.has(k)) { seen.add(k); out.push(t); }
        }
      }
      return out;
    }
    case "zeroOrMore":
      return alpForward(store, path.inner, x);
    case "oneOrMore":
      return oneOrMoreForward(store, path.inner, x);
    case "zeroOrOne":
      return distinctTerms([x, ...evalPathNodes(store, path.inner, x)]);
  }
}

/** eval⁻¹(x, path): the set of nodes y with (y, path, x) — mirror of
 * evalPathNodes used by inverse() and bound-object evaluation. */
function evalPathNodesBackward(store: Store, path: PathExpr, x: Term): Term[] {
  switch (path.type) {
    case "iri":
      return store.match(undefined, path.iri, x).map((q) => q.s);
    case "inverse":
      return evalPathNodes(store, path.inner, x);
    case "alt": {
      const out: Term[] = [];
      const seen = new Set<string>();
      for (const opt of path.options) {
        for (const t of evalPathNodesBackward(store, opt, x)) {
          const k = termKey(t);
          if (!seen.has(k)) { seen.add(k); out.push(t); }
        }
      }
      return out;
    }
    case "zeroOrMore":
      return alpBackward(store, path.inner, x);
    case "oneOrMore":
      return oneOrMoreBackward(store, path.inner, x);
    case "zeroOrOne":
      return distinctTerms([x, ...evalPathNodesBackward(store, path.inner, x)]);
  }
}

function distinctTerms(terms: Term[]): Term[] {
  const seen = new Set<string>();
  const out: Term[] = [];
  for (const t of terms) {
    const k = termKey(t);
    if (!seen.has(k)) { seen.add(k); out.push(t); }
  }
  return out;
}

/** ALP with a visited set: cycle-safe transitive closure including the start
 * node (the zero-length step of ZeroOrMorePath). The step function is
 * evalPathNodes over the operator's inner expression — any composed form. */
function alpForward(store: Store, inner: PathExpr, start: Term): Term[] {
  const visited = new Set<string>();
  const out: Term[] = [];
  const walk = (x: Term): void => {
    const k = termKey(x);
    if (visited.has(k)) return;
    visited.add(k);
    out.push(x);
    for (const n of evalPathNodes(store, inner, x)) walk(n);
  };
  walk(start);
  return out;
}

function alpBackward(store: Store, inner: PathExpr, start: Term): Term[] {
  const visited = new Set<string>();
  const out: Term[] = [];
  const walk = (x: Term): void => {
    const k = termKey(x);
    if (visited.has(k)) return;
    visited.add(k);
    out.push(x);
    for (const n of evalPathNodesBackward(store, inner, x)) walk(n);
  };
  walk(start);
  return out;
}

/** OneOrMorePath: the ≥1-hop reachable set — ALP seeded with the first-step
 * neighbors only, so the start node appears exactly when a cycle or loop
 * reaches it in one or more hops (§18.4). Cycle-safe. */
function oneOrMoreForward(store: Store, inner: PathExpr, start: Term): Term[] {
  const visited = new Set<string>();
  const out: Term[] = [];
  const walk = (x: Term): void => {
    const k = termKey(x);
    if (visited.has(k)) return;
    visited.add(k);
    out.push(x);
    for (const n of evalPathNodes(store, inner, x)) walk(n);
  };
  for (const first of evalPathNodes(store, inner, start)) walk(first);
  return out;
}

function oneOrMoreBackward(store: Store, inner: PathExpr, start: Term): Term[] {
  const visited = new Set<string>();
  const out: Term[] = [];
  const walk = (x: Term): void => {
    const k = termKey(x);
    if (visited.has(k)) return;
    visited.add(k);
    out.push(x);
    for (const n of evalPathNodesBackward(store, inner, x)) walk(n);
  };
  for (const first of evalPathNodesBackward(store, inner, start)) walk(first);
  return out;
}

function graphNodes(store: Store): Term[] {
  const seen = new Set<string>();
  const out: Term[] = [];
  for (const q of store.match()) {
    for (const t of [q.s, q.o]) {
      const k = termKey(t);
      if (!seen.has(k)) { seen.add(k); out.push(t); }
    }
  }
  return out;
}

function collectVars(group: Group): string[] {
  const out = new Set<string>();
  const walk = (elements: Group) => {
    for (const el of elements) {
      if (el.type === "bgp") for (const tp of el.triples) for (const t of [tp.s, tp.p, tp.o]) if (isVar(t)) out.add(t.name);
      if (el.type === "path") for (const t of [el.s, el.o]) if (isVar(t)) out.add(t.name);
      if (el.type === "optional") walk(el.group);
      if (el.type === "union") for (const g of el.groups) walk(g);
      if (el.type === "values") for (const b of el.bindings) for (const k of Object.keys(b)) out.add(k);
      if (el.type === "subselect") {
        // only the projected variables of a subquery are in scope outside it
        if (el.query.vars || el.query.selectExprs.length > 0) for (const v of projectionNames(el.query) ?? []) out.add(v);
        else walk(el.query.where);
      }
    }
  };
  walk(group);
  return [...out];
}
