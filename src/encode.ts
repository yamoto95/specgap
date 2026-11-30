import type { Encoded } from "./types.ts";

// Live JS values <-> the recorder's tagged codec.
// encode() always sorts object keys: observations are compared by their JSON text, so two
// variants that build the same object in a different key order must encode the same.
//
//   undefined {$u:1}   NaN/±Infinity/-0 {$n}   bigint {$big}   symbol {$sym}   function {$f: name}
//   cycle {$cyc: depth}   Map {$m: [[k, v]]}   Set {$s: [...]}   Date {$d}   URL {$url}   RegExp {$re}
//   Error {$err: class, msg}   typed array {$bytes: base64}   object {$o: [[key, value]], $cls?}

const NUMBER_TAG = new Map<number, string>([
  [Infinity, "Inf"],
  [-Infinity, "-Inf"],
]);

export function encode(v: unknown, seen = new Map<object, number>()): Encoded {
  if (v === undefined) return { $u: 1 };
  if (v === null || typeof v === "boolean" || typeof v === "string") return v;
  if (typeof v === "number") {
    if (Number.isNaN(v)) return { $n: "NaN" };
    if (Object.is(v, -0)) return { $n: "-0" };
    return NUMBER_TAG.has(v) ? { $n: NUMBER_TAG.get(v)! } : v;
  }
  if (typeof v === "bigint") return { $big: String(v) };
  if (typeof v === "symbol") return { $sym: String(v) };
  if (typeof v === "function") return { $f: v.name || "anon" };
  const o = v as object;
  if (seen.has(o)) return { $cyc: seen.get(o)! };
  seen.set(o, seen.size);
  try {
    const rec = (x: unknown) => encode(x, seen);
    if (Array.isArray(o)) return o.map(rec);
    if (o instanceof Map) return { $m: [...o].map(([k, x]) => [rec(k), rec(x)]) };
    if (o instanceof Set) return { $s: [...o].map(rec) };
    if (o instanceof Date) return { $d: Number.isNaN(o.valueOf()) ? "Invalid" : o.toISOString() };
    if (o instanceof URL) return { $url: o.href };
    if (o instanceof RegExp) return { $re: String(o) };
    if (o instanceof Error) return { $err: o.constructor?.name ?? "Error", msg: String(o.message) };
    if (ArrayBuffer.isView(o)) return { $bytes: Buffer.from(o.buffer, o.byteOffset, o.byteLength).toString("base64") };
    const proto: unknown = Object.getPrototypeOf(o);
    const cls = proto === Object.prototype ? undefined : proto === null ? "null" : ((proto as { constructor?: { name?: string } }).constructor?.name ?? "?");
    const entries: [string, Encoded][] = [];
    for (const k of Object.keys(o).sort()) {
      let x: unknown;
      try {
        x = (o as Record<string, unknown>)[k];
      } catch (e) {
        x = { $getterThrew: String((e as Error)?.message) };
      }
      entries.push([k, rec(x)]);
    }
    return cls ? { $o: entries, $cls: cls } : { $o: entries };
  } finally {
    // Only true cycles count: a subobject shared by two branches is encoded twice.
    seen.delete(o);
  }
}

const NUMBERS: Record<string, number> = { NaN: NaN, Inf: Infinity, "-Inf": -Infinity, "-0": -0 };

/** Encoded -> a fresh live value. Functions come back as inert stubs; symbols, regexps, cycles and bytes stay tagged. */
export function revive(e: Encoded): unknown {
  if (e === null || typeof e !== "object") return e;
  if (Array.isArray(e)) return e.map(revive);
  if ("$u" in e) return undefined;
  if ("$n" in e) return NUMBERS[String(e.$n)];
  if ("$big" in e) return BigInt(String(e.$big));
  if ("$f" in e) return function stub() {};
  if ("$m" in e) return new Map((e.$m as [Encoded, Encoded][]).map(([k, x]) => [revive(k), revive(x)]));
  if ("$s" in e) return new Set((e.$s as Encoded[]).map(revive));
  if ("$d" in e) return new Date(e.$d === "Invalid" ? NaN : String(e.$d));
  if ("$url" in e) return new URL(String(e.$url));
  if ("$o" in e) {
    const o: Record<string, unknown> = e.$cls === "null" ? Object.create(null) : {};
    // defineProperty, so a "__proto__" key stays an own property instead of replacing the prototype.
    for (const [k, x] of e.$o as [string, Encoded][]) Object.defineProperty(o, k, { value: revive(x), enumerable: true, writable: true, configurable: true });
    return o;
  }
  if ("$err" in e) return new Error(String(e.msg));
  return e;
}
