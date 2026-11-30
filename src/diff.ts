import { canon, cpCompare, isObject, pyFloatRepr } from "./codec.ts";
import type { Channel, DiffKind, Entry, Value } from "./types.ts";

// Leaf divergences between two decoded outputs, their diffKind, and where in the output they sit.
// Paths are tuples of object keys (strings) and list indices (numbers).

export type PathPart = string | number;
export type Path = readonly PathPart[];

/** Stands in for a key or index the value does not have. */
export const ABSENT = "<absent>";

export function getPath(v: Value, parts: Path): Value {
  let cur = v;
  for (const p of parts) {
    if (typeof p === "number") {
      if (!Array.isArray(cur) || p >= cur.length) return ABSENT;
      cur = cur[p]!;
    } else {
      if (!isObject(cur) || !Object.hasOwn(cur, p)) return ABSENT;
      cur = cur[p]!;
    }
  }
  return cur;
}

/** One more step of a normalized path: indices become [*], keys under a data-keyed parent become {*}. */
export function stepNormalized(prefix: string, p: PathPart, varKeys: ReadonlySet<string>): string {
  if (typeof p === "number") return prefix + "[*]";
  return prefix + (prefix ? "." : "") + (varKeys.has(prefix) ? "{*}" : p);
}

export function normalizedPath(parts: Path, varKeys: ReadonlySet<string>): string {
  let s = "";
  for (const p of parts) s = stepNormalized(s, p, varKeys);
  return s;
}

export function concretePath(parts: Path): string {
  let s = "";
  for (const p of parts) s += typeof p === "number" ? `[${p}]` : (s ? "." : "") + p;
  return s;
}

/**
 * Normalized parent paths whose keys are data (SKUs, ids): across all outputs, the union of keys
 * is at least twice the largest single key set, and at least 4. Optional keys stay named.
 */
export function varKeyParents(outputs: readonly Value[]): Set<string> {
  let vars = new Set<string>();
  for (let round = 0; round < 3; round++) {
    const seen = new Map<string, { union: Set<string>; max: number }>();
    const walk = (v: Value, at: string): void => {
      if (Array.isArray(v)) {
        for (const x of v) walk(x, at + "[*]");
      } else if (isObject(v)) {
        const keys = Object.keys(v);
        let s = seen.get(at);
        if (!s) seen.set(at, (s = { union: new Set(), max: 0 }));
        for (const k of keys) s.union.add(k);
        s.max = Math.max(s.max, keys.length);
        for (const k of keys) walk(v[k]!, stepNormalized(at, k, vars));
      }
    };
    for (const o of outputs) walk(o, "");
    const next = new Set([...seen].filter(([p, s]) => p && s.union.size >= Math.max(4, 2 * s.max)).map(([p]) => p));
    if (next.size === vars.size && [...next].every((p) => vars.has(p))) break;
    vars = next;
  }
  return vars;
}

// ---- numbers inside strings ----

// Python's \d is any Unicode decimal digit, and float() reads them.
const NUM = /-?\p{Nd}+(?:\.\p{Nd}+)?/gu;
const ND = /\p{Nd}/u;
const digitCache = new Map<string, string>();
function asciiDigit(d: string): string {
  let v = digitCache.get(d);
  if (v === undefined) {
    // Unicode encodes every decimal digit set as 10 consecutive code points from 0 to 9.
    const cp = d.codePointAt(0)!;
    let start = cp;
    while (start > 0 && ND.test(String.fromCodePoint(start - 1))) start--;
    v = String((cp - start) % 10);
    digitCache.set(d, v);
  }
  return v;
}
const pyFloat = (s: string): number => Number.parseFloat(s.replace(/\p{Nd}/gu, asciiDigit));

/** Every number in the string replaced by Python's repr of its float value ("23" and "23.0" both become "23.0"). */
export const numnorm = (s: string): string => s.replace(NUM, (m) => pyFloatRepr(pyFloat(m)));

/** Replaces every number in s with `with`. */
export const maskNumbers = (s: string, by: string): string => s.replace(NUM, by);

// ---- leaf classification ----

const isScalar = (x: Value) => x === null || typeof x !== "object";

function typeName(v: Value): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  return typeof v;
}

const sortedCanon = (xs: Value[], f: (v: Value) => string) => xs.map(f).sort(cpCompare);
const sameList = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i]);

export function classifyLeaf(a: Value, b: Value, err: boolean): { diffKind: DiffKind; typeChanged: boolean } {
  if (a === ABSENT || b === ABSENT) return { diffKind: "key-presence", typeChanged: false };
  if (typeof a === "string" && typeof b === "string") {
    if (numnorm(a) === numnorm(b)) return { diffKind: "number-format-only", typeChanged: false };
    return { diffKind: err ? "error-wording-only" : "value-change", typeChanged: false };
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    if (sameList(sortedCanon(a, canon), sortedCanon(b, canon))) return { diffKind: "ordering-only", typeChanged: false };
    if ([...a, ...b].every((x) => typeof x === "string")) {
      const norm = (x: Value) => numnorm(x as string);
      if (sameList(sortedCanon(a, norm), sortedCanon(b, norm))) return { diffKind: "number-format-only", typeChanged: false };
      if (err && a.length === b.length) return { diffKind: "error-wording-only", typeChanged: false };
    }
    return { diffKind: "set-membership", typeChanged: false };
  }
  return { diffKind: "value-change", typeChanged: typeName(a) !== typeName(b) };
}

export interface Leaf {
  parts: PathPart[];
  diffKind: DiffKind;
  typeChanged: boolean;
  a: Value;
  b: Value;
}

/** Leaf divergences between two decoded outputs. Object keys are visited in code point order. */
export function diff(a: Value, b: Value, err: boolean, parts: PathPart[] = []): Leaf[] {
  if (canon(a) === canon(b)) return [];
  if (isObject(a) && isObject(b)) {
    const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort(cpCompare);
    return keys.flatMap((k) =>
      Object.hasOwn(a, k) && Object.hasOwn(b, k)
        ? diff(a[k]!, b[k]!, err, [...parts, k])
        : [{ parts: [...parts, k], diffKind: "key-presence" as const, typeChanged: false, a: Object.hasOwn(a, k) ? a[k]! : ABSENT, b: Object.hasOwn(b, k) ? b[k]! : ABSENT }],
    );
  }
  if (Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.length > 0 && ![...a, ...b].every(isScalar)) {
    return a.flatMap((x, i) => diff(x, b[i]!, err, [...parts, i]));
  }
  return [{ parts, ...classifyLeaf(a, b, err), a, b }];
}

// ---- channels and error kinds, by entry kind ----

export function channelOf(entry: Entry, parts: Path): Channel {
  const [head, field] = parts;
  switch (entry.kind) {
    case "http":
      if (head !== "ok" || parts.length < 2) return "thrown-error";
      if (field === "status") return "http-status";
      return typeof field === "string" && entry.captures.includes(field) ? "outbound-request" : "response-field";
    case "cli":
      if (head !== "ok" || parts.length < 2) return "thrown-error";
      return field === "exit" ? "exit-code" : "stdout";
    case "function":
      if (head === "argsAfter") return "argument-mutation";
      if (head === "throws" || head === "msg") return "thrown-error";
      if (head === "polluted") return "prototype";
      return "return-value";
  }
}

const isInt = (v: Value): v is number => typeof v === "number" && Number.isInteger(v);
/** A CLI exit that counts as failing: present and not 0 (Python's `not in (0, ABSENT)`, so false counts as 0). */
export const failingExit = (e: Value): boolean => e !== ABSENT && e !== 0 && e !== false;

export function isErrorOutput(entry: Entry, o: Value): boolean {
  switch (entry.kind) {
    case "http": {
      const s = getPath(o, ["ok", "status"]);
      return isInt(s) && s >= 400;
    }
    case "cli":
      return failingExit(getPath(o, ["ok", "exit"]));
    case "function":
      return isObject(o) && Object.hasOwn(o, "throws");
  }
}

/** Both sides are the same kind of error: the same HTTP status, the same failing exit code, or the same thrown class. */
export function errorContext(entry: Entry, a: Value, b: Value): boolean {
  switch (entry.kind) {
    case "http": {
      const sa = getPath(a, ["ok", "status"]);
      return isInt(sa) && sa === getPath(b, ["ok", "status"]) && sa >= 400;
    }
    case "cli": {
      const ea = getPath(a, ["ok", "exit"]);
      return canon(ea) === canon(getPath(b, ["ok", "exit"])) && failingExit(ea);
    }
    case "function":
      return isObject(a) && isObject(b) && Object.hasOwn(a, "throws") && canon(a.throws!) === canon(Object.hasOwn(b, "throws") ? b.throws! : null);
  }
}
