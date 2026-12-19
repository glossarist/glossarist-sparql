// SPARQL v0 subset: tokenizer -> recursive-descent parser -> AST.
// SELECT (DISTINCT) / ASK / CONSTRUCT / DESCRIBE (VarOrIri+ | '*', simple
// DESCRIBE over the queried dataset view); BGPs (a, prefixed names, literals);
// OPTIONAL; UNION; VALUES; FILTER (comparisons, regex/lang/datatype/bound,
// &&, ||, !); ORDER BY / LIMIT / OFFSET; PREFIX / BASE; subqueries;
// BIND(expr AS ?var); SELECT (expr AS ?var) projections; aggregates
// (COUNT/SUM/MIN/MAX/AVG/SAMPLE/GROUP_CONCAT) with GROUP BY / HAVING;
// property paths in predicate position per the SPARQL 1.1 Path grammar:
// PathAlternative (`|`, binds loosest) over PathEltOrInverse — inverse (`^elt`)
// and the postfix mods ZeroOrMorePath (`elt*`), OneOrMorePath (`elt+`),
// ZeroOrOnePath (`elt?`); `^` and the mods bind tighter than `|`. A bare `?`
// (no following name) is a PathMod, a `?name` is a variable — same
// disambiguation the spec grammar makes.
// Named graphs: GRAPH (VarOrIri) GroupGraphPattern, and dataset selection with
// FROM / FROM NAMED on every query form (see parseDatasetClause).
// Deliberately out of scope v0: sequence paths (p/q), negated paths (!...),
// SERVICE, UPDATE; solution modifiers after CONSTRUCT/DESCRIBE (trailing LIMIT
// etc. are ignored, the CONSTRUCT precedent). Known-unsupported features fail
// with explicit errors naming the feature (see parseGroup / parseVerb).
import { iri, blank, literal, isVar, type Term, type PatternTerm, type TriplePattern } from "./terms.js";

export class SparqlSyntaxError extends Error {}

export type AggregateFunc = "count" | "sum" | "min" | "max" | "avg" | "sample" | "group_concat";

export type Expr =
  | { type: "or" | "and"; left: Expr; right: Expr }
  | { type: "not"; inner: Expr }
  | { type: "compare"; op: "=" | "!=" | "<" | ">" | "<=" | ">="; left: Expr; right: Expr }
  | { type: "call"; name: "regex" | "lang" | "datatype" | "bound" | "str"; args: Expr[] }
  | { type: "aggregate"; func: AggregateFunc; distinct: boolean; arg: Expr | null; separator: string }
  | { type: "exists"; pattern: Group; negated: boolean }
  | { type: "term"; term: PatternTerm };

/** One projected (expr AS ?var) item of a SELECT clause. */
export interface SelectExpr { expr: Expr; name: string }
/** One GROUP BY condition: a plain Var, or (Expression [AS ?var]). */
export interface GroupCondition { expr: Expr; as?: string }
/** One ORDER BY condition: a variable or a bracketted expression. */
export type OrderItem = { kind: "var"; name: string; desc: boolean } | { kind: "expr"; expr: Expr; desc: boolean };

/** DatasetClause per SPARQL 1.1 §13: FROM builds the default view (union of
 * the listed graphs), FROM NAMED scopes GRAPH. Absent = the whole store. */
export type Dataset = { default: Term[]; named: Term[] };

export type Query =
  | { form: "select"; distinct: boolean; vars: string[] | null; selectExprs: SelectExpr[]; groupBy: GroupCondition[]; having: Expr[]; where: Group; order: OrderItem[]; limit: number | null; offset: number; dataset?: Dataset }
  | { form: "ask"; where: Group; dataset?: Dataset }
  | { form: "construct"; template: TriplePattern[]; where: Group; dataset?: Dataset }
  /** DESCRIBE (VarOrIri+ | '*') [WHERE Group]: `terms === null` is the '*'
   * form, `where === null` is a bare describe (no WHERE clause). */
  | { form: "describe"; terms: PatternTerm[] | null; where: Group | null; dataset?: Dataset };
export type SelectQuery = Extract<Query, { form: "select" }>;

/** Property path expression per SPARQL 1.1 §18.3: a predicate IRI, its inverse,
 * alternatives of path expressions, and the zero-or-more / one-or-more /
 * zero-or-one closure of any of those. */
export type PathExpr =
  | { type: "iri"; iri: Term }
  | { type: "alt"; options: PathExpr[] }
  | { type: "inverse"; inner: PathExpr }
  | { type: "zeroOrMore"; inner: PathExpr }
  | { type: "oneOrMore"; inner: PathExpr }
  | { type: "zeroOrOne"; inner: PathExpr };

export type GroupElement =
  | { type: "bgp"; triples: TriplePattern[] }
  | { type: "path"; s: PatternTerm; path: PathExpr; o: PatternTerm }
  | { type: "optional"; group: Group }
  | { type: "union"; groups: Group[] }
  | { type: "values"; bindings: Record<string, Term | null>[] }
  | { type: "subselect"; query: SelectQuery }
  | { type: "bind"; expr: Expr; name: string }
  | { type: "minus"; group: Group }
  | { type: "graph"; name: PatternTerm; group: Group }
  | { type: "filter"; expr: Expr };
export type Group = GroupElement[];

export type { TriplePattern };

const AGGREGATES = new Set(["COUNT", "SUM", "MIN", "MAX", "AVG", "SAMPLE", "GROUP_CONCAT"]);

type Token =
  | { kind: "kw"; text: string }
  | { kind: "var"; text: string }
  | { kind: "iri"; text: string }
  | { kind: "pname"; text: string }
  | { kind: "bnode"; text: string }
  | { kind: "string"; text: string; tag?: string }
  | { kind: "number"; text: string }
  | { kind: "punct"; text: string };

export function tokenize(input: string): Token[] {
  const toks: Token[] = [];
  let i = 0;
  const nameChar = (c: string) => /[A-Za-z0-9_À-ǿ%\\.-]/.test(c);
  while (i < input.length) {
    const c = input[i];
    if (/\s/.test(c)) { i++; continue; }
    if (c === "#") { while (i < input.length && input[i] !== "\n") i++; continue; }
    if (c === '"') {
      let j = i + 1, out = "";
      while (j < input.length && input[j] !== '"') {
        if (input[j] === "\\") { out += input[j + 1]; j += 2; continue; }
        out += input[j]; j++;
      }
      let tag: string | undefined;
      if (input[j + 1] === "@") {
        let k = j + 2; while (k < input.length && /[A-Za-z-]/.test(input[k])) k++;
        tag = input.slice(j + 2, k).toLowerCase(); j = k;
      } else if (input[j + 1] === "^" && input[j + 2] === "^") {
        let k = j + 3, dt = "";
        if (input[k] === "<") {
          k++;
          while (k < input.length && input[k] !== ">") { dt += input[k]; k++; }
          tag = dt; j = k; // skip the closing '>'
        } else {
          while (k < input.length && (nameChar(input[k]) || input[k] === ":")) { dt += input[k]; k++; }
          tag = dt; j = k - 1;
        }
      }
      toks.push({ kind: "string", text: out, tag });
      i = j + 1; continue;
    }
    if (c === "$" || c === "?") {
      let j = i + 1, out = "";
      while (j < input.length && /[A-Za-z0-9_]/.test(input[j])) { out += input[j]; j++; }
      // Bare `?`/`$` with no variable name is not a Var: `elt?` is the
      // ZeroOrOnePath PathMod (the spec grammar separates Var from PathMod the
      // same way — a Var requires a VARNAME after the sigil).
      if (out.length === 0) { toks.push({ kind: "punct", text: c }); i++; continue; }
      toks.push({ kind: "var", text: out }); i = j; continue;
    }
    if (c === "<" && input[i + 1] === "=") { toks.push({ kind: "punct", text: "<=" }); i += 2; continue; }
    if (c === "<") {
      // IRIREF only when a closing '>' follows before any whitespace; otherwise
      // the relational operator '<' (e.g. FILTER (?x < 10)).
      let j = i + 1, out = "";
      while (j < input.length && input[j] !== ">" && !/\s/.test(input[j])) { out += input[j]; j++; }
      if (input[j] === ">") { toks.push({ kind: "iri", text: out }); i = j + 1; continue; }
      toks.push({ kind: "punct", text: "<" }); i++; continue;
    }
    if (c === "_" && input[i + 1] === ":") {
      let j = i + 2, out = "";
      while (j < input.length && nameChar(input[j])) { out += input[j]; j++; }
      toks.push({ kind: "bnode", text: out }); i = j; continue;
    }
    if (c === ":") {
      // default-prefix prefixed name (":local" or bare ":" in PREFIX decls)
      let j = i + 1, out = ":";
      while (j < input.length && (nameChar(input[j]) || input[j] === ":")) { out += input[j]; j++; }
      toks.push({ kind: "pname", text: out }); i = j; continue;
    }
    if (/[A-Za-z]/.test(c)) {
      let j = i, out = "";
      while (j < input.length && (nameChar(input[j]) || input[j] === ":")) { out += input[j]; j++; }
      if (out.includes(":")) toks.push({ kind: "pname", text: out });
      // Keywords are case-insensitive per the spec; the `a` predicate shorthand
      // is the one lowercase-only keyword.
      else toks.push({ kind: "kw", text: out.length === 1 && out.toLowerCase() === "a" ? out : out.toUpperCase() });
      i = j; continue;
    }
    if (/[0-9]/.test(c) || (c === "-" && /[0-9]/.test(input[i + 1] ?? "")) || (c === "+" && /[0-9]/.test(input[i + 1] ?? ""))) {
      let j = i, out = "";
      while (j < input.length && /[0-9.eE+-]/.test(input[j])) { out += input[j]; j++; }
      toks.push({ kind: "number", text: out }); i = j; continue;
    }
    if (c === "&" && input[i + 1] === "&") { toks.push({ kind: "punct", text: "&&" }); i += 2; continue; }
    if (c === "|" && input[i + 1] === "|") { toks.push({ kind: "punct", text: "||" }); i += 2; continue; }
    if (c === "!" && input[i + 1] === "=") { toks.push({ kind: "punct", text: "!=" }); i += 2; continue; }
    if (c === ">" && input[i + 1] === "=") { toks.push({ kind: "punct", text: ">=" }); i += 2; continue; }
    toks.push({ kind: "punct", text: c }); i++;
  }
  return toks;
}

type St = { toks: Token[]; i: number; prefixes: Record<string, string>; base: string };

function peek(st: St): Token | undefined { return st.toks[st.i]; }
function isKw(st: St, ...words: string[]): boolean { const t = peek(st); return !!t && t.kind === "kw" && words.includes(t.text); }
function eatKw(st: St, word: string): void { if (!isKw(st, word)) throw new SparqlSyntaxError(`expected ${word}, got ${peek(st)?.text ?? "end"}`); next(st); }
function next(st: St): Token { const t = st.toks[st.i++]; if (!t) throw new SparqlSyntaxError("unexpected end of query"); return t; }
function punct(st: St, p: string): void { const t = next(st); if (t.kind !== "punct" || t.text !== p) throw new SparqlSyntaxError(`expected "${p}", got ${t.text}`); }

/** DatasetClause := 'FROM' ( DefaultGraphClause | 'NAMED' SourceSelector )+
 *  — supported since the multi-graph store: FROM restricts the default view
 *  to the union of the listed graphs, FROM NAMED scopes GRAPH. Keywords are
 *  case-insensitive per the spec. */
function parseDatasetClause(st: St): Dataset | undefined {
  if (!isKw(st, "FROM")) return undefined;
  const ds: Dataset = { default: [], named: [] };
  while (isKw(st, "FROM")) {
    next(st);
    if (isKw(st, "NAMED")) {
      next(st);
      const pt = patternTermToken(st, next(st));
      if (isVar(pt)) throw new SparqlSyntaxError("FROM NAMED expects an IRI, not a variable");
      ds.named.push(pt);
    } else {
      const pt = patternTermToken(st, next(st));
      if (isVar(pt)) throw new SparqlSyntaxError("FROM expects an IRI, not a variable");
      ds.default.push(pt);
    }
  }
  return ds.default.length || ds.named.length ? ds : undefined;
}

function resolvePname(st: St, pname: string): string {
  const colon = pname.indexOf(":");
  const ns = st.prefixes[pname.slice(0, colon)];
  if (ns === undefined) throw new SparqlSyntaxError(`unknown prefix: ${pname}`);
  return ns + pname.slice(colon + 1);
}

/** A datatype tag is either a full IRI (`<...>`) or a prefixed name (`xsd:decimal`). */
function resolveDatatype(st: St, tag: string | undefined): string | undefined {
  if (!tag || !tag.includes(":") || /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(tag)) return tag;
  return resolvePname(st, tag);
}

function patternTermToken(st: St, t: Token): PatternTerm {
  if (t.kind === "var") return { kind: "var", name: t.text };
  if (t.kind === "kw" && t.text === "a") return iri("http://www.w3.org/1999/02/22-rdf-syntax-ns#type");
  if (t.kind === "iri") return iri(t.text);
  if (t.kind === "pname") return iri(resolvePname(st, t.text));
  if (t.kind === "bnode") return blank(t.text);
  if (t.kind === "string") return literal(t.text, resolveDatatype(st, t.tag));
  if (t.kind === "number") return literal(t.text, { datatype: t.text.includes(".") ? "http://www.w3.org/2001/XMLSchema#decimal" : "http://www.w3.org/2001/XMLSchema#integer" });
  if (t.kind === "kw" && (t.text === "TRUE" || t.text === "FALSE")) return literal(t.text.toLowerCase(), { datatype: "http://www.w3.org/2001/XMLSchema#boolean" });
  throw new SparqlSyntaxError(`unexpected token in pattern: ${t.text}`);
}

function patternTerm(st: St): PatternTerm {
  return patternTermToken(st, next(st));
}

/** Parses one predicate position: a plain term (variable or IRI), or — in
 * WHERE patterns — a property path expression (SPARQL 1.1 Path). */
type Verb = { kind: "term"; term: PatternTerm } | { kind: "path"; path: PathExpr };

function parseVerb(st: St, allowPaths: boolean): Verb {
  const t = peek(st)!;
  if (allowPaths && t.kind === "punct" && (t.text === "(" || t.text === "^")) {
    // PathEltOrInverse in verb position: parenthesized group or `^elt`.
    return { kind: "path", path: parsePathAlternative(st) };
  }
  // `!` in verb position can only start a NegatedPropertySet — deliberately out
  // of scope v0 (mirrors the sequence-path rejection).
  if (allowPaths && t.kind === "punct" && t.text === "!") throw new SparqlSyntaxError("negated property paths (!elt) are not supported");
  const term = patternTermToken(st, next(st));
  if (isVar(term) || !allowPaths) return { kind: "term", term };
  // A plain predicate stays a plain term; a path only starts when a path
  // operator (alternative, inverse-following, or a postfix mod) follows the IRI.
  const nt = peek(st);
  const startsPath = !!nt && nt.kind === "punct" && (nt.text === "*" || nt.text === "+" || nt.text === "?" || nt.text === "|" || nt.text === "/");
  if (!startsPath) return { kind: "term", term };
  return { kind: "path", path: parsePathAlternative(st, parsePathElt(st, { type: "iri", iri: term })) };
}

/** PathAlternative: PathSequence ('|' PathSequence)* — `|` binds loosest.
 * Chains of alternatives flatten into one `alt` node. (PathSequence reduces to
 * PathEltOrInverse here: sequence paths (`/`) are not supported.) */
function parsePathAlternative(st: St, first?: PathExpr): PathExpr {
  let path = first ?? parsePathEltOrInverse(st);
  for (;;) {
    const t = peek(st);
    if (t?.kind === "punct" && t.text === "|") {
      next(st);
      const right = parsePathEltOrInverse(st);
      const lefts = path.type === "alt" ? path.options : [path];
      const rights = right.type === "alt" ? right.options : [right];
      path = { type: "alt", options: [...lefts, ...rights] };
      continue;
    }
    break;
  }
  if (peek(st)?.kind === "punct" && peek(st)!.text === "/") throw new SparqlSyntaxError("sequence paths (p/q) are not supported");
  return path;
}

/** PathEltOrInverse: PathElt | '^' PathElt. The inverse binds tighter than `|`:
 * `^p1|p2` parses as (^p1)|p2. */
function parsePathEltOrInverse(st: St): PathExpr {
  if (peek(st)?.kind === "punct" && peek(st)!.text === "^") {
    next(st);
    return { type: "inverse", inner: parsePathElt(st) };
  }
  return parsePathElt(st);
}

/** PathElt: PathPrimary PathMod? — at most one postfix mod; a second one is a
 * syntax error just as in the grammar (`p**` is invalid; `(p*)*` is legal and
 * parsed via the parenthesized primary). */
function parsePathElt(st: St, primary?: PathExpr): PathExpr {
  const prim = primary ?? parsePathPrimary(st);
  const t = peek(st);
  if (!t || t.kind !== "punct") return prim;
  if (t.text === "*") { next(st); return { type: "zeroOrMore", inner: prim }; }
  if (t.text === "+") { next(st); return { type: "oneOrMore", inner: prim }; }
  if (t.text === "?") { next(st); return { type: "zeroOrOne", inner: prim }; }
  return prim;
}

/** PathPrimary: iri | 'a' | '(' Path ')' — negated forms (!...) unsupported. */
function parsePathPrimary(st: St): PathExpr {
  const t = peek(st)!;
  if (t.kind === "punct" && t.text === "(") {
    next(st);
    const inner = parsePathAlternative(st);
    punct(st, ")");
    return inner;
  }
  if (t.kind === "punct" && t.text === "!") throw new SparqlSyntaxError("negated property paths (!elt) are not supported");
  const term = patternTermToken(st, next(st));
  if (isVar(term)) throw new SparqlSyntaxError("variables are not allowed inside a property path");
  if (term.kind !== "iri") throw new SparqlSyntaxError(`invalid property path element: ${term.kind}`);
  return { type: "iri", iri: term };
}

/** Parses a triples block (one or more subjects) into group elements: a BGP
 * for plain predicates, plus one path element per path predicate. */
function parseTriplesSameSubject(st: St, allowPaths: boolean): GroupElement[] {
  const elements: GroupElement[] = [];
  let triples: TriplePattern[] = [];
  const flush = () => { if (triples.length > 0) { elements.push({ type: "bgp", triples }); triples = []; } };
  const s = patternTerm(st);
  for (;;) {
    const verb = parseVerb(st, allowPaths);
    for (;;) {
      const o = patternTerm(st);
      if (verb.kind === "term") triples.push({ s, p: verb.term, o });
      else elements.push({ type: "path", s, path: verb.path, o });
      if (peek(st)?.kind === "punct" && peek(st)!.text === ",") { next(st); continue; }
      break;
    }
    if (peek(st)?.kind === "punct" && peek(st)!.text === ";") {
      next(st);
      if (peek(st)?.kind === "punct" && (peek(st)!.text === "." || peek(st)!.text === "}")) break;
      continue;
    }
    break;
  }
  flush();
  if (peek(st)?.kind === "punct" && peek(st)!.text === ".") next(st);
  return elements;
}

function parseGroup(st: St): Group {
  punct(st, "{");
  const group: Group = [];
  for (;;) {
    const t = peek(st);
    if (!t) throw new SparqlSyntaxError("unexpected end inside group");
    if (t.kind === "punct" && t.text === "}") { next(st); return group; }
    if (t.kind === "punct" && t.text === ".") { next(st); continue; }
    if (t.kind === "kw" && t.text === "FILTER") {
      next(st);
      group.push({ type: "filter", expr: parseConstraint(st) });
      continue;
    }
    if (t.kind === "kw" && t.text === "OPTIONAL") {
      next(st);
      group.push({ type: "optional", group: parseGroup(st) });
      continue;
    }
    if (t.kind === "kw" && t.text === "MINUS") {
      next(st);
      group.push({ type: "minus", group: parseGroup(st) });
      continue;
    }
    if (t.kind === "kw" && t.text === "BIND") {
      next(st);
      punct(st, "(");
      const expr = parseExpr(st);
      eatKw(st, "AS");
      const v = next(st);
      if (v.kind !== "var") throw new SparqlSyntaxError("expected variable after AS");
      punct(st, ")");
      group.push({ type: "bind", expr, name: v.text });
      continue;
    }
    if (t.kind === "punct" && t.text === "{") {
      const follower = st.toks[st.i + 1];
      if (follower?.kind === "kw" && follower.text === "SELECT") {
        next(st); // consume "{"
        next(st); // consume "SELECT" (parseSelectQuery expects it consumed)
        const query = parseSelectQuery(st);
        punct(st, "}");
        group.push({ type: "subselect", query });
        continue;
      }
      const groups: Group[] = [parseGroup(st)];
      while (isKw(st, "UNION")) { next(st); groups.push(parseGroup(st)); }
      group.push(groups.length === 1 ? { type: "union", groups } : { type: "union", groups });
      continue;
    }
    if (t.kind === "kw" && t.text === "VALUES") {
      next(st);
      group.push(parseValues(st));
      continue;
    }
    // GRAPH (VarOrIri) GroupGraphPattern — scoping a group to one named graph
    // (a variable binds the graph IRI per solution).
    if (t.kind === "kw" && t.text.toUpperCase() === "GRAPH") {
      next(st);
      const name = patternTermToken(st, next(st));
      const inner = parseGroup(st);
      group.push({ type: "graph", name, group: inner });
      continue;
    }
    if (t.kind === "kw" && t.text.toUpperCase() === "SERVICE") {
      throw new SparqlSyntaxError("SERVICE not supported");
    }
    // triples block (one or more subjects)
    group.push(...parseTriplesSameSubject(st, true));
  }
}

function parseValues(st: St): { type: "values"; bindings: Record<string, Term | null>[] } {
  const vars: string[] = [];
  if (peek(st)?.kind === "var") {
    vars.push(next(st).text);
  } else {
    punct(st, "(");
    while (peek(st)?.kind === "var") vars.push(next(st).text);
    punct(st, ")");
  }
  punct(st, "{");
  const bindings: Record<string, Term | null>[] = [];
  for (;;) {
    if (peek(st)?.kind === "punct" && peek(st)!.text === "}") { next(st); break; }
    const binding: Record<string, Term | null> = {};
    if (vars.length === 1) {
      const t = peek(st)!;
      if (t.kind === "kw" && t.text === "UNDEF") { next(st); binding[vars[0]] = null; }
      else { const term = patternTerm(st); if (isVar(term)) throw new SparqlSyntaxError("variable not allowed in VALUES data block"); binding[vars[0]] = term; }
      bindings.push(binding);
      continue;
    }
    punct(st, "(");
    for (const v of vars) {
      const t = peek(st)!;
      if (t.kind === "kw" && t.text === "UNDEF") { next(st); binding[v] = null; continue; }
      const term = patternTerm(st);
      if (isVar(term)) throw new SparqlSyntaxError("variable not allowed in VALUES data block");
      binding[v] = term;
    }
    punct(st, ")");
    bindings.push(binding);
  }
  return { type: "values", bindings };
}

const BUILTINS = new Set(["REGEX", "LANG", "DATATYPE", "BOUND", "STR"]);

function parseConstraint(st: St): Expr {
  const t = peek(st)!;
  if (t.kind === "punct" && t.text === "(") return parseBracketted(st);
  if (t.kind === "kw" && t.text === "EXISTS") { next(st); return parseExists(st, false); }
  if (t.kind === "kw" && t.text === "NOT") { next(st); eatKw(st, "EXISTS"); return parseExists(st, true); }
  if (t.kind === "kw" && AGGREGATES.has(t.text.toUpperCase())) return parseAggregate(st);
  if (t.kind === "kw" && BUILTINS.has(t.text.toUpperCase())) return parseBuiltIn(st);
  throw new SparqlSyntaxError(`expected constraint, got ${t.text}`);
}

function parseExists(st: St, negated: boolean): Expr {
  return { type: "exists", pattern: parseGroup(st), negated };
}

function parseBracketted(st: St): Expr {
  punct(st, "(");
  const e = parseOr(st);
  punct(st, ")");
  return e;
}

function parseBuiltIn(st: St): Expr {
  const name = next(st).text.toLowerCase() as "regex" | "lang" | "datatype" | "bound";
  punct(st, "(");
  const args: Expr[] = [parseExpr(st)];
  while (peek(st)?.kind === "punct" && peek(st)!.text === ",") { next(st); args.push(parseExpr(st)); }
  punct(st, ")");
  return { type: "call", name, args };
}

/** Aggregate: COUNT([DISTINCT] (*|expr)), SUM/MIN/MAX/AVG/SAMPLE([DISTINCT] expr),
 * GROUP_CONCAT([DISTINCT] expr [; SEPARATOR=str]). Default separator per
 * SPARQL 1.1 §18.5.1.7 is U+0020. */
function parseAggregate(st: St): Expr {
  const raw = next(st).text.toUpperCase();
  const func = (raw === "GROUP_CONCAT" ? "group_concat" : raw.toLowerCase()) as AggregateFunc;
  punct(st, "(");
  const distinct = isKw(st, "DISTINCT");
  if (distinct) next(st);
  let arg: Expr | null = null;
  let separator = " ";
  if (peek(st)?.kind === "punct" && peek(st)!.text === "*") {
    next(st);
    if (func !== "count") throw new SparqlSyntaxError(`* is only valid in COUNT(*)`);
  } else {
    arg = parseExpr(st);
  }
  if (peek(st)?.kind === "punct" && peek(st)!.text === ";") {
    next(st);
    eatKw(st, "SEPARATOR");
    punct(st, "=");
    const sep = next(st);
    if (sep.kind !== "string") throw new SparqlSyntaxError("expected string after SEPARATOR=");
    if (func !== "group_concat") throw new SparqlSyntaxError("SEPARATOR is only valid in GROUP_CONCAT");
    separator = sep.text;
  }
  punct(st, ")");
  return { type: "aggregate", func, distinct, arg, separator };
}

function parsePrimary(st: St): Expr {
  const t = peek(st)!;
  if (t.kind === "punct" && t.text === "(") return parseBracketted(st);
  if (t.kind === "punct" && t.text === "!") { next(st); return { type: "not", inner: parsePrimary(st) }; }
  if (t.kind === "kw" && t.text === "EXISTS") { next(st); return parseExists(st, false); }
  if (t.kind === "kw" && t.text === "NOT") { next(st); eatKw(st, "EXISTS"); return parseExists(st, true); }
  if (t.kind === "kw" && AGGREGATES.has(t.text.toUpperCase())) return parseAggregate(st);
  if (t.kind === "kw" && BUILTINS.has(t.text.toUpperCase())) return parseBuiltIn(st);
  next(st);
  return { type: "term", term: patternTermToken(st, t) };
}

function parseCompare(st: St): Expr {
  let left = parsePrimary(st);
  for (;;) {
    const t = peek(st);
    if (t?.kind === "punct" && ["=", "!="].includes(t.text)) { next(st); left = { type: "compare", op: t.text as "=" | "!=", left, right: parsePrimary(st) }; continue; }
    if (t?.kind === "punct" && (t.text === "<" || t.text === "<=")) { next(st); left = { type: "compare", op: t.text as "<" | "<=", left, right: parsePrimary(st) }; continue; }
    if (t?.kind === "punct" && (t.text === ">" || t.text === ">=")) { next(st); left = { type: "compare", op: t.text as ">" | ">=", left, right: parsePrimary(st) }; continue; }
    break;
  }
  return left;
}

function parseAnd(st: St): Expr {
  let left = parseCompare(st);
  while (peek(st)?.kind === "punct" && peek(st)!.text === "&&") { next(st); left = { type: "and", left, right: parseCompare(st) }; }
  return left;
}

function parseOr(st: St): Expr {
  let left = parseAnd(st);
  while (peek(st)?.kind === "punct" && peek(st)!.text === "||") { next(st); left = { type: "or", left, right: parseAnd(st) }; }
  return left;
}

function parseExpr(st: St): Expr { return parseOr(st); }

function parseSolutionModifier(st: St, q: Extract<Query, { form: "select" }>): void {
  // GROUP BY GroupCondition+ — Var | (Expression [AS Var]) | BuiltInCall
  if (isKw(st, "GROUP")) {
    next(st);
    eatKw(st, "BY");
    for (;;) {
      const t = peek(st);
      if (!t) break;
      if (t.kind === "var") { next(st); q.groupBy.push({ expr: { type: "term", term: { kind: "var", name: t.text } } }); continue; }
      if (t.kind === "punct" && t.text === "(") {
        next(st);
        const expr = parseExpr(st);
        let as: string | undefined;
        if (isKw(st, "AS")) { next(st); const v = next(st); if (v.kind !== "var") throw new SparqlSyntaxError("expected variable after AS"); as = v.text; }
        punct(st, ")");
        q.groupBy.push({ expr, as });
        continue;
      }
      if (t.kind === "kw" && BUILTINS.has(t.text.toUpperCase())) { q.groupBy.push({ expr: parseBuiltIn(st) }); continue; }
      break;
    }
    if (q.groupBy.length === 0) throw new SparqlSyntaxError("expected group conditions after GROUP BY");
  }
  // HAVING Constraint+ (aggregates allowed inside)
  if (isKw(st, "HAVING")) {
    next(st);
    for (;;) {
      const t = peek(st);
      if (!t) break;
      if (t.kind === "punct" && t.text === "(") { q.having.push(parseConstraint(st)); continue; }
      if (t.kind === "kw" && (AGGREGATES.has(t.text.toUpperCase()) || BUILTINS.has(t.text.toUpperCase()) || t.text === "EXISTS" || t.text === "NOT")) { q.having.push(parseConstraint(st)); continue; }
      break;
    }
    if (q.having.length === 0) throw new SparqlSyntaxError("expected constraints after HAVING");
  }
  if (isKw(st, "ORDER")) {
    next(st); eatKw(st, "BY");
    for (;;) {
      const t = peek(st);
      if (!t) break;
      if (t.kind === "kw" && (t.text === "ASC" || t.text === "DESC")) {
        const desc = t.text === "DESC";
        next(st);
        if (peek(st)?.kind === "punct" && peek(st)!.text === "(") q.order.push({ kind: "expr", expr: parseBracketted(st), desc });
        else { const v = next(st); if (v.kind !== "var") throw new SparqlSyntaxError("expected variable or (expression) after ASC/DESC"); q.order.push({ kind: "var", name: v.text, desc }); }
        continue;
      }
      if (t.kind === "var") { next(st); q.order.push({ kind: "var", name: t.text, desc: false }); continue; }
      if (t.kind === "punct" && t.text === "(") { q.order.push({ kind: "expr", expr: parseBracketted(st), desc: false }); continue; }
      break;
    }
  }
  if (isKw(st, "LIMIT")) { next(st); const t = next(st); if (t.kind !== "number") throw new SparqlSyntaxError("expected number after LIMIT"); q.limit = Number(t.text); }
  if (isKw(st, "OFFSET")) { next(st); const t = next(st); if (t.kind !== "number") throw new SparqlSyntaxError("expected number after OFFSET"); q.offset = Number(t.text); }
}

/** Parses the SELECT form (projection + WHERE + solution modifiers).
 * The SELECT keyword is already consumed. Shared by the top-level query
 * and in-group subqueries. */
function parseSelectQuery(st: St): SelectQuery {
  const distinct = isKw(st, "DISTINCT");
  if (distinct) next(st);
  let vars: string[] | null = null;
  const selectExprs: SelectExpr[] = [];
  if (peek(st)?.kind === "punct" && peek(st)!.text === "*") { next(st); }
  else {
    vars = [];
    // SelectClause: ( Var | ( Expression AS Var ) )+ | '*'
    for (;;) {
      const t = peek(st);
      if (!t) break;
      if (t.kind === "var") { vars.push(next(st).text); continue; }
      if (t.kind === "punct" && t.text === "(") {
        next(st);
        const expr = parseExpr(st);
        eatKw(st, "AS");
        const v = next(st);
        if (v.kind !== "var") throw new SparqlSyntaxError("expected variable after AS");
        punct(st, ")");
        selectExprs.push({ expr, name: v.text });
        continue;
      }
      break;
    }
    if (vars.length === 0 && selectExprs.length === 0) throw new SparqlSyntaxError("expected variables, (expr AS ?var), or * after SELECT");
  }
  const dataset = parseDatasetClause(st);
  if (isKw(st, "WHERE")) next(st);
  const where = parseGroup(st);
  const q: SelectQuery = { form: "select", distinct, vars, selectExprs, groupBy: [], having: [], where, order: [], limit: null, offset: 0, dataset: dataset ?? undefined };
  parseSolutionModifier(st, q);
  if (q.vars === null && q.groupBy.length > 0) {
    throw new SparqlSyntaxError("SELECT * is not allowed with GROUP BY"); // §16.1.1
  }
  return q;
}

export function parseQuery(input: string): Query {
  const st: St = {
    toks: tokenize(input), i: 0, base: "",
    prefixes: {
      gloss: "https://www.glossarist.org/ontologies/",
      skos: "http://www.w3.org/2004/02/skos/core#",
      skosxl: "http://www.w3.org/2008/05/skos-xl#",
      isothes: "http://purl.org/iso25964/skos-thes#",
      dcterms: "http://purl.org/dc/terms/", prov: "http://www.w3.org/ns/prov#",
      owl: "http://www.w3.org/2002/07/owl#", rdf: "http://www.w3.org/1999/02/22-rdf-syntax-ns#",
      rdfs: "http://www.w3.org/2000/01/rdf-schema#", xsd: "http://www.w3.org/2001/XMLSchema#",
    },
  };
  while (isKw(st, "PREFIX")) {
    next(st);
    const pname = next(st);
    if (pname.kind !== "pname" || !pname.text.endsWith(":")) throw new SparqlSyntaxError("expected prefix name ending in ':'");
    const ns = next(st);
    if (ns.kind !== "iri") throw new SparqlSyntaxError("expected namespace IRIREF");
    st.prefixes[pname.text.slice(0, -1)] = ns.text;
  }
  if (isKw(st, "BASE")) { next(st); const t = next(st); if (t.kind !== "iri") throw new SparqlSyntaxError("expected base IRIREF"); st.base = t.text; }

  const form = next(st);
  if (form.kind !== "kw") throw new SparqlSyntaxError("expected SELECT, ASK, CONSTRUCT or DESCRIBE");

  if (form.text === "ASK") {
    const dataset = parseDatasetClause(st);
    if (isKw(st, "WHERE")) next(st);
    const where = parseGroup(st);
    return { form: "ask", where, dataset: dataset ?? undefined };
  }

  if (form.text === "CONSTRUCT") {
    const template = parseConstructTemplate(st);
    const dataset = parseDatasetClause(st);
    if (isKw(st, "WHERE")) next(st);
    const where = parseGroup(st);
    return { form: "construct", template, where, dataset: dataset ?? undefined };
  }

  if (form.text === "DESCRIBE") {
    // DescribeQuery := 'DESCRIBE' (VarOrIri+ | '*') DatasetClause* WhereClause?
    let terms: PatternTerm[] | null = null;
    if (peek(st)?.kind === "punct" && peek(st)!.text === "*") next(st);
    else {
      terms = [];
      for (;;) {
        const t = peek(st);
        if (!t || !(t.kind === "var" || t.kind === "iri" || t.kind === "pname")) break;
        terms.push(patternTermToken(st, t)); // VarOrIri: a variable or an IRI (plain/prefixed)
        next(st);
      }
      if (terms.length === 0) throw new SparqlSyntaxError("expected resource (IRI or variable) or * after DESCRIBE");
    }
    const dataset = parseDatasetClause(st);
    let where: Group | null = null;
    if (isKw(st, "WHERE")) { next(st); where = parseGroup(st); }
    return { form: "describe", terms, where, dataset: dataset ?? undefined };
  }

  if (form.text !== "SELECT") throw new SparqlSyntaxError(`unsupported form: ${form.text}`);
  return parseSelectQuery(st);
}

export function parseConstructTemplate(st: St): TriplePattern[] {
  punct(st, "{");
  const triples: TriplePattern[] = [];
  for (;;) {
    const t = peek(st);
    if (t?.kind === "punct" && t.text === "}") { next(st); return triples; }
    if (t?.kind === "punct" && t.text === ".") { next(st); continue; }
    for (const el of parseTriplesSameSubject(st, false)) {
      if (el.type !== "bgp") throw new SparqlSyntaxError("property paths are not allowed in a CONSTRUCT template");
      triples.push(...el.triples);
    }
  }
}
