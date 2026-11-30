import type { Encoded, Value } from "./types.ts";

// The recorder's tagged codec and its decoder, plus the string helpers the rest of the pipeline needs:
// code point length, code point order, and a repr of values in Python's notation.

export function isObject(v: unknown): v is { [key: string]: Value } {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/** `$o` -> object, `$u` -> "<undefined>", `$n` -> "<NaN>", `$err` -> {$err, msg}, any other tagged object -> keys wrapped in <>. */
export function decode(e: Encoded): Value {
  if (Array.isArray(e)) return e.map(decode);
  if (!isObject(e)) return e;
  const o = e as { [key: string]: Encoded };
  if ("$o" in o) return Object.fromEntries((o.$o as [string, Encoded][]).map(([k, v]) => [k, decode(v)]));
  if ("$u" in o) return "<undefined>";
  if ("$n" in o) return `<${String(o.$n)}>`;
  if ("$err" in o) return { $err: o.$err as Value, msg: (o.msg ?? null) as Value };
  return Object.fromEntries(Object.entries(o).map(([k, v]) => [`<${k}>`, decode(v)]));
}

/** Compares strings by code point, as Python's `<` does. */
export function cpCompare(a: string, b: string): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const x = a.charCodeAt(i);
    const y = b.charCodeAt(i);
    if (x !== y) return remap(x) - remap(y);
  }
  return a.length - b.length;
}
// Surrogates stand for code points above U+FFFF, so they must sort after U+E000..U+FFFF.
const remap = (c: number) => (c >= 0xd800 && c <= 0xdfff ? c + 0x2000 : c >= 0xe000 ? c - 0x800 : c);

/** Element-wise comparison of tuples of strings or numbers, Python style. */
export function tupleCompare(a: readonly (string | number)[], b: readonly (string | number)[]): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const x = a[i]!;
    const y = b[i]!;
    const c = typeof x === "number" && typeof y === "number" ? x - y : cpCompare(String(x), String(y));
    if (c !== 0) return c;
  }
  return a.length - b.length;
}

export const sortStrings = <T extends string>(xs: Iterable<T>): T[] => [...xs].sort(cpCompare);

/** Python `len()` of a string. */
export function cpLength(s: string): number {
  let n = s.length;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      const d = s.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) {
        n--;
        i++;
      }
    }
  }
  return n;
}

/** Python `s[:n]`. */
export const cpSlice = (s: string, n: number): string => (cpLength(s) <= n ? s : Array.from(s).slice(0, n).join(""));

/** `json.dumps(v, ensure_ascii=False, sort_keys=True)` as an equality key: keys in code point order. */
export function canon(v: Value): string {
  if (Array.isArray(v)) return `[${v.map(canon).join(",")}]`;
  if (isObject(v)) {
    const keys = Object.keys(v).sort(cpCompare);
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canon(v[k]!)}`).join(",")}}`;
  }
  return JSON.stringify(v);
}

/**
 * Python `repr(float(x))`: the shortest round-trip digits, fixed notation when the decimal point
 * falls within 16 digits, otherwise exponent notation with at least two exponent digits.
 */
export function pyFloatRepr(x: number): string {
  if (Number.isNaN(x)) return "nan";
  if (!Number.isFinite(x)) return x > 0 ? "inf" : "-inf";
  const sign = x < 0 || Object.is(x, -0) ? "-" : "";
  const ax = Math.abs(x);
  if (ax === 0) return `${sign}0.0`;
  const [mant, ex] = ax.toExponential().split("e") as [string, string];
  const digits = mant.replace(".", "");
  const exp = Number(ex);
  const decpt = exp + 1;
  if (decpt <= -4 || decpt > 16) {
    const m = digits.length > 1 ? `${digits[0]}.${digits.slice(1)}` : digits;
    const e = String(Math.abs(exp)).padStart(2, "0");
    return `${sign}${m}e${exp < 0 ? "-" : "+"}${e}`;
  }
  if (decpt <= 0) return `${sign}0.${"0".repeat(-decpt)}${digits}`;
  if (decpt >= digits.length) return `${sign}${digits}${"0".repeat(decpt - digits.length)}.0`;
  return `${sign}${digits.slice(0, decpt)}.${digits.slice(decpt)}`;
}

/** Python's display of a JSON number: ints print as digits, floats as `repr`. */
const pyNumber = (n: number): string => (Number.isInteger(n) && Math.abs(n) < 1e21 ? String(n) : pyFloatRepr(n));

/** `json.dumps(v, ensure_ascii=False)`: Python's default separators, keys in insertion order. */
export function pyDumps(v: Value): string {
  if (v === null) return "null";
  if (typeof v === "number") return pyNumber(v);
  if (typeof v === "boolean" || typeof v === "string") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(pyDumps).join(", ")}]`;
  return `{${Object.entries(v).map(([k, x]) => `${JSON.stringify(k)}: ${pyDumps(x)}`).join(", ")}}`;
}

/** Python `str(v)` for the scalars messages are built from; containers fall back to pyDumps. */
export function pyStr(v: Value | undefined): string {
  if (v === undefined || v === null) return "None";
  if (typeof v === "boolean") return v ? "True" : "False";
  if (typeof v === "number") return pyNumber(v);
  if (typeof v === "string") return v;
  return pyDumps(v);
}

/** Python truthiness of a decoded value. */
export function truthy(v: Value | undefined): boolean {
  if (v === undefined || v === null || v === false || v === 0 || v === "") return false;
  if (Array.isArray(v)) return v.length > 0;
  if (isObject(v)) return Object.keys(v).length > 0;
  return true;
}

/** The display form of a value: the string itself, or its JSON, cut to n code points. */
export function short(v: Value, n = 240): string {
  const s = typeof v === "string" ? v : pyDumps(v);
  return cpLength(s) <= n ? s : cpSlice(s, n) + "…";
}
