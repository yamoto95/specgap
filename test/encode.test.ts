import { describe, expect, it } from "vitest";
import { decode, encode, revive } from "../src/index.ts";

describe("encode and revive", () => {
  it("round-trips the values JSON loses", () => {
    const v = { u: undefined, nan: NaN, neg: -0, inf: -Infinity, big: 10n, m: new Map([["k", new Set([1, 2])]]), d: new Date("2026-11-29T00:00:00Z"), url: new URL("https://example.com/a?b=1") };
    const back = revive(encode(v)) as typeof v;
    expect(Object.hasOwn(back, "u") && back.u === undefined).toBe(true);
    expect(back.nan).toBeNaN();
    expect(Object.is(back.neg, -0)).toBe(true);
    expect(back.inf).toBe(-Infinity);
    expect(back.big).toBe(10n);
    expect(back.m).toEqual(new Map([["k", new Set([1, 2])]]));
    expect(back.d.toISOString()).toBe("2026-11-29T00:00:00.000Z");
    expect(back.url.href).toBe("https://example.com/a?b=1");
  });

  it("encodes two objects with the same entries the same, whatever order their keys were added in", () => {
    expect(JSON.stringify(encode({ b: 1, a: [{ y: 2, x: 1 }] }))).toBe(JSON.stringify(encode({ a: [{ x: 1, y: 2 }], b: 1 })));
  });

  it("keeps a __proto__ key as data and gives every revive a fresh copy", () => {
    const e = encode(JSON.parse('{"__proto__": {"polluted": true}, "list": [1]}'));
    const a = revive(e) as { list: number[] };
    a.list.push(2);
    expect((revive(e) as { list: number[] }).list).toEqual([1]);
    expect(({} as { polluted?: boolean }).polluted).toBeUndefined();
    expect(Object.keys(a)).toEqual(["__proto__", "list"]);
  });

  it("tags cycles, functions and errors so any value can be recorded", () => {
    const o: { self?: unknown; f: () => void; e: Error } = { f: function named() {}, e: new TypeError("bad") };
    o.self = o;
    expect(decode(encode(o))).toEqual({ e: { $err: "TypeError", msg: "bad" }, f: { "<$f>": "named" }, self: { "<$cyc>": 0 } });
  });
});
