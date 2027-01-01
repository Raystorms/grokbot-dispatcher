import { it } from "node:test";
import assert from "node:assert/strict";
import { load } from "../../lib/check-load.mjs";

const { toCsv } = await load("src/csv.js");
const one = (name) => toCsv([{ name }], ["name"]).split("name\n")[1];

it("doubles quotes", () => assert.equal(one('Mug 12" "Classic"'), '"Mug 12"" ""Classic"""\n'));

it("quotes line breaks", () => {
  assert.equal(one("Mug\nblue"), '"Mug\nblue"\n');
  assert.equal(one("Mug\r\nblue"), '"Mug\r\nblue"\n');
});

it("doubles quotes next to a comma", () => assert.equal(one('A "b", c'), '"A ""b"", c"\n'));

it("leaves plain values alone", () => {
  assert.equal(toCsv([{ a: "x", b: null, c: 0 }], ["a", "b", "c"]), "a,b,c\nx,,0\n");
  assert.equal(one("Mug, blue"), '"Mug, blue"\n');
});
