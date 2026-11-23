import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { clamp, fmtPct, parseResetMs, round1 } from "../lib/usage/numbers.js";

describe("usage numbers: parseResetMs", () => {
  it("empty input is null: undefined, null and the empty string", () => {
    assert.equal(parseResetMs(undefined), null);
    assert.equal(parseResetMs(null), null);
    assert.equal(parseResetMs(""), null);
  });

  it("a number is epoch milliseconds as it is, 0 and -0 included; NaN and infinities are null", () => {
    assert.equal(parseResetMs(1_795_478_400_000), 1_795_478_400_000);
    assert.equal(parseResetMs(0), 0);
    assert.ok(Object.is(parseResetMs(-0), -0));
    assert.equal(parseResetMs(NaN), null);
    assert.equal(parseResetMs(Infinity), null);
    assert.equal(parseResetMs(-Infinity), null);
  });

  it("an ISO string is parsed to the same milliseconds a number gives", () => {
    assert.equal(parseResetMs("2026-11-24T00:00:00Z"), 1_795_478_400_000);
    assert.equal(parseResetMs("2026-11-24T00:00:00.500Z"), 1_795_478_400_500);
    assert.equal(parseResetMs("2026-11-24T00:00:00Z"), parseResetMs(1_795_478_400_000));
  });

  it("a string that is not a date is null, digits in a string included (a number is the only epoch form)", () => {
    assert.equal(parseResetMs("garbage"), null);
    assert.equal(parseResetMs("1795478400000"), null);
    assert.equal(parseResetMs(true), null);
    assert.equal(parseResetMs([]), null);
    assert.equal(parseResetMs({}), null);
  });
});

describe("usage numbers: round1", () => {
  it("rounds to one decimal", () => {
    assert.equal(round1(12.34), 12.3);
    assert.equal(round1(12.35), 12.4);
    assert.equal(round1(99.95), 100);
    assert.equal(round1(40), 40);
  });

  it("NaN, -0 and a negative that rounds to zero come out as +0", () => {
    assert.ok(Object.is(round1(NaN), 0));
    assert.ok(Object.is(round1(-0), 0));
    assert.ok(Object.is(round1(-0.04), 0));
    assert.ok(Object.is(round1(0.04), 0));
  });

  it("empty and non-numeric input coerces the way arithmetic does: '' and null are 0, undefined (NaN) comes out as 0, infinities stay", () => {
    assert.equal(round1(""), 0);
    assert.equal(round1(null), 0);
    assert.equal(round1(undefined), 0);
    assert.equal(round1(Infinity), Infinity);
    assert.equal(round1(-Infinity), -Infinity);
  });
});

describe("usage numbers: fmtPct", () => {
  it("a whole number prints bare, any other to one decimal", () => {
    assert.equal(fmtPct(40), "40%");
    assert.equal(fmtPct(12.34), "12.3%");
    assert.equal(fmtPct(12.35), "12.3%");
    assert.equal(fmtPct(99.95), "100.0%");
    assert.equal(fmtPct(0.04), "0.0%");
    assert.equal(fmtPct(-0.04), "-0.0%");
  });

  it("-0 prints as 0, NaN and the infinities as their own words", () => {
    assert.equal(fmtPct(-0), "0%");
    assert.equal(fmtPct(0), "0%");
    assert.equal(fmtPct(NaN), "NaN%");
    assert.equal(fmtPct(Infinity), "Infinity%");
    assert.equal(fmtPct(-Infinity), "-Infinity%");
  });

  it("empty input is not a number and throws, as the copies it replaced did", () => {
    assert.throws(() => fmtPct(""), TypeError);
    assert.throws(() => fmtPct(null), TypeError);
    assert.throws(() => fmtPct(undefined), TypeError);
  });
});

describe("usage numbers: clamp", () => {
  it("holds a value between its bounds", () => {
    assert.equal(clamp(5, 0, 100), 5);
    assert.equal(clamp(-5, 0, 100), 0);
    assert.equal(clamp(500, 0, 100), 100);
    assert.equal(clamp(0, 0, 100), 0);
    assert.equal(clamp(100, 0, 100), 100);
  });

  it("NaN stays NaN, and -0 inside the range comes out as +0", () => {
    assert.ok(Number.isNaN(clamp(NaN, 0, 100)));
    assert.ok(Object.is(clamp(-0, 0, 100), 0));
    assert.ok(Number.isNaN(clamp(5, NaN, 100)));
  });
});
