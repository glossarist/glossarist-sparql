// Dictionary-encoded quadstore built for a 128 MB Worker: terms interned to
// integer ids, quads appended as four slots (s, p, o, graph) into one
// Int32Array during load, then every binding pattern compressed into flat
// sorted arrays (CSR: unique keys + offsets + quad ids) and served by binary
// search. Deterministic iteration by insertion order.
//
// Graphs: each quad carries its named graph (interned like any term; -1 for
// the default graph). The default view is the UNION of all graphs — existing
// queries are unaffected — and GRAPH / FROM / FROM NAMED restrict or
// enumerate through match(..., g) and graphs().
//
// Memory is the design constraint. The server builds one store from every
// tenant's lossless JSON-LD: 432k quads, 142k terms. A layout with one Map
// entry per index key measured 290-420 MB of heap (per-key Map entries,
// HeapNumber keys and small arrays dominate — not the quads). This layout
// is a few typed arrays: ~60 MB for the same data, after a one-time sort.
import { type Quad, type Term } from "./terms.js";

// Pair keys are exact doubles: a < 2^26, b < 2^26 → a * 2^26 + b < 2^52.
const KEY_BASE = 1 << 26;
const MAX_TERMS = 1 << 26;
const MAX_QUADS = 1 << 26;

// Binding patterns; "none" scans the quad buffer directly.
type Pattern = "sp" | "po" | "os" | "s" | "p" | "o" | "g";
const PATTERNS: Pattern[] = ["sp", "po", "os", "s", "p", "o", "g"];

/** Compressed index for one binding pattern: unique keys, start offsets, quad ids in insertion order. */
type Csr = { keys: Float64Array; offsets: Uint32Array; ids: Uint32Array };

export class QuadStore {
  // termKey → id in two levels so a literal's text is stored once: the outer
  // map's key string IS the term's value string.
  private iriIds = new Map<string, number>();
  private bnodeIds = new Map<string, number>();
  private literalIds = new Map<string, Map<string, number>>(); // value → (datatype|lang → id)
  private list: Term[] = [];

  private buf = new Int32Array(1 << 16);
  private count = 0;
  // Insert-time dedupe is scoped to the current (graph, subject) block:
  // JSON-LD arrives grouped by node, so duplicates sit in one short block.
  // finalize() also removes duplicates globally, so set semantics hold either
  // way.
  private lastSubject = -1;
  private lastGraph = -1;
  private subjectObjects = new Map<number, number[]>(); // predicate id → object ids of the current subject

  private indexes: Map<Pattern, Csr> | null = null; // built by finalize()

  private idOf(t: Term): number {
    if (t.kind === "iri") {
      let id = this.iriIds.get(t.value);
      if (id === undefined) { id = this.add(t); this.iriIds.set(t.value, id); }
      return id;
    }
    if (t.kind === "bnode") {
      let id = this.bnodeIds.get(t.value);
      if (id === undefined) { id = this.add(t); this.bnodeIds.set(t.value, id); }
      return id;
    }
    const suffix = `${t.datatype ?? ""}|${t.lang ?? ""}`;
    let inner = this.literalIds.get(t.value);
    if (!inner) { inner = new Map(); this.literalIds.set(t.value, inner); }
    let id = inner.get(suffix);
    if (id === undefined) { id = this.add(t); inner.set(suffix, id); }
    return id;
  }

  private add(t: Term): number {
    const id = this.list.length;
    if (id >= MAX_TERMS) throw new Error(`QuadStore supports at most ${MAX_TERMS} distinct terms`);
    this.list.push(t);
    return id;
  }

  /** The interned term equal to `t` (inserting it if new). */
  intern(t: Term): Term {
    return this.list[this.idOf(t)];
  }

  private lookup(t: Term): number | undefined {
    if (t.kind === "iri") return this.iriIds.get(t.value);
    if (t.kind === "bnode") return this.bnodeIds.get(t.value);
    return this.literalIds.get(t.value)?.get(`${t.datatype ?? ""}|${t.lang ?? ""}`);
  }

  /** Append a quad (g: named graph; undefined = default). Returns false for a
   * duplicate visible at insert time (same graph+subject block); duplicates
   * split across nodes are reported true and removed by finalize() — readers
   * always see set semantics. */
  insert(q: Quad & { g?: Term }): boolean {
    const s = this.idOf(q.s), p = this.idOf(q.p), o = this.idOf(q.o);
    const g = q.g ? this.idOf(q.g) : -1;
    if (s !== this.lastSubject || g !== this.lastGraph) { this.lastSubject = s; this.lastGraph = g; this.subjectObjects.clear(); }
    let objects = this.subjectObjects.get(p);
    if (!objects) { objects = []; this.subjectObjects.set(p, objects); }
    if (objects.includes(o)) return false; // set semantics: RDF graphs are sets
    objects.push(o);
    if (this.count >= MAX_QUADS) throw new Error(`QuadStore supports at most ${MAX_QUADS} quads`);
    if (this.count * 4 + 4 > this.buf.length) {
      const grown = new Int32Array(this.buf.length * 2);
      grown.set(this.buf);
      this.buf = grown;
    }
    const i = this.count * 4;
    this.buf[i] = s; this.buf[i + 1] = p; this.buf[i + 2] = o; this.buf[i + 3] = g;
    this.count++;
    this.indexes = null;
    return true;
  }

  /** Drop duplicates that the subject-scoped check cannot see (a subject
   * split across nodes), keeping first occurrences; preserves order. */
  private dedupe(): void {
    const order = Array.from({ length: this.count }, (_, i) => i);
    order.sort((a, b) => {
      for (let k = 0; k < 4; k++) {
        const d = this.buf[a * 4 + k] - this.buf[b * 4 + k];
        if (d !== 0) return d;
      }
      return a - b;
    });
    let removed = 0;
    for (let r = 1; r < order.length; r++) {
      const a = order[r - 1], b = order[r];
      if (
        this.buf[a * 4] === this.buf[b * 4] && this.buf[a * 4 + 1] === this.buf[b * 4 + 1] &&
        this.buf[a * 4 + 2] === this.buf[b * 4 + 2] && this.buf[a * 4 + 3] === this.buf[b * 4 + 3]
      ) {
        this.buf[b * 4] = -1; // tombstone: subject ids are never negative
        removed++;
      }
    }
    if (removed === 0) return;
    let w = 0;
    for (let r = 0; r < this.count; r++) {
      const i = r * 4;
      if (this.buf[i] === -1) continue;
      if (w !== r) { this.buf[w * 4] = this.buf[i]; this.buf[w * 4 + 1] = this.buf[i + 1]; this.buf[w * 4 + 2] = this.buf[i + 2]; this.buf[w * 4 + 3] = this.buf[i + 3]; }
      w++;
    }
    this.count -= removed;
  }

  private keyOf(pattern: Pattern, id: number): number {
    const s = this.buf[id * 4], p = this.buf[id * 4 + 1], o = this.buf[id * 4 + 2];
    switch (pattern) {
      case "sp": return s * KEY_BASE + p;
      case "po": return p * KEY_BASE + o;
      case "os": return o * KEY_BASE + s;
      case "s": return s;
      case "p": return p;
      case "g": return this.buf[id * 4 + 3];
      default: return o;
    }
  }

  /** Build the six pattern indexes. Ids are sorted by key with insertion
   * order preserved inside a key (a stable sort over ascending ids). */
  private build(pattern: Pattern): Csr {
    const n = this.count;
    const keys = new Float64Array(n);
    for (let r = 0; r < n; r++) keys[r] = this.keyOf(pattern, r);
    const order = Array.from({ length: n }, (_, i) => i);
    order.sort((a, b) => keys[a] - keys[b] || a - b);
    const ids = new Uint32Array(n);
    let unique = 0;
    for (let r = 0; r < n; r++) {
      const id = order[r];
      ids[r] = id;
      if (r === 0 || keys[id] !== keys[order[r - 1]]) unique++;
    }
    const ukeys = new Float64Array(unique);
    const offsets = new Uint32Array(unique + 1);
    let u = -1;
    for (let r = 0; r < n; r++) {
      const id = order[r];
      if (u < 0 || keys[id] !== ukeys[u]) { u++; ukeys[u] = keys[id]; offsets[u] = r; }
    }
    offsets[unique] = n;
    return { keys: ukeys, offsets, ids };
  }

  private finalize(): void {
    if (this.indexes) return;
    this.dedupe();
    this.subjectObjects.clear();
    this.lastSubject = -1;
    this.indexes = new Map(PATTERNS.map((p) => [p, this.build(p)]));
  }

  private idsFor(pattern: Pattern, key: number): number[] {
    const csr = this.indexes!.get(pattern)!;
    // binary search for the first key >= target
    let lo = 0, hi = csr.keys.length - 1, found = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      if (csr.keys[mid] === key) { found = mid; break; }
      if (csr.keys[mid] < key) lo = mid + 1; else hi = mid - 1;
    }
    if (found < 0) return [];
    const from = csr.offsets[found], to = csr.offsets[found + 1];
    const out: number[] = [];
    for (let r = from; r < to; r++) out.push(csr.ids[r]);
    // insertion order inside a key is ascending id; patterns whose first
    // element is not the leading sort key may interleave, so restore it.
    out.sort((a, b) => a - b);
    return out;
  }

  private quad(id: number): Quad {
    const i = id * 4;
    const quad: Quad & { g?: Term } = { s: this.list[this.buf[i]], p: this.list[this.buf[i + 1]], o: this.list[this.buf[i + 2]] };
    if (this.buf[i + 3] >= 0) quad.g = this.list[this.buf[i + 3]];
    return quad;
  }

  /** Match by binding pattern; every bound term is honored (a fully-bound
   * match is an existence check), and a bound graph restricts to that graph.
   * Without a graph the default view is the union of all graphs. Results are
   * in insertion order. */
  match(s?: Term, p?: Term, o?: Term, g?: Term): (Quad & { g?: Term })[] {
    this.finalize();
    const si = s ? this.lookup(s) : undefined;
    const pi = p ? this.lookup(p) : undefined;
    const oi = o ? this.lookup(o) : undefined;
    const gi = g ? this.lookup(g) : undefined;
    if ((s && si === undefined) || (p && pi === undefined) || (o && oi === undefined) || (g && gi === undefined)) return [];
    const hasS = si !== undefined, hasP = pi !== undefined, hasO = oi !== undefined, hasG = gi !== undefined;
    let ids: number[];
    if (hasG) {
      ids = this.idsFor("g", gi!);
      ids = ids.filter((id) =>
        (!hasS || this.buf[id * 4] === si) && (!hasP || this.buf[id * 4 + 1] === pi) && (!hasO || this.buf[id * 4 + 2] === oi));
    } else if (hasS && hasP) ids = this.idsFor("sp", si! * KEY_BASE + pi!).filter((id) => !hasO || this.buf[id * 4 + 2] === oi);
    else if (hasP && hasO) ids = this.idsFor("po", pi! * KEY_BASE + oi!);
    else if (hasS && hasO) ids = this.idsFor("os", oi! * KEY_BASE + si!);
    else if (hasS) ids = this.idsFor("s", si!);
    else if (hasP) ids = this.idsFor("p", pi!);
    else if (hasO) ids = this.idsFor("o", oi!);
    else ids = Array.from({ length: this.count }, (_, i) => i);
    return ids.map((id) => this.quad(id));
  }

  /** The distinct named graphs, in term-interning order. */
  graphs(): Term[] {
    this.finalize();
    const out: Term[] = [];
    const csr = this.indexes!.get("g")!;
    for (let u = 0; u < csr.keys.length; u++) {
      const gid = csr.keys[u];
      if (gid >= 0) out.push(this.list[gid]);
    }
    return out;
  }

  /** Visit every quad in insertion order without materializing them all. */
  forEach(fn: (q: Quad) => void): void {
    this.finalize();
    for (let id = 0; id < this.count; id++) fn(this.quad(id));
  }

  get size(): number {
    this.finalize();
    return this.count;
  }

  get distinctTerms(): number {
    return this.list.length;
  }
}
