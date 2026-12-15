import { test } from "node:test";
import assert from "node:assert/strict";
import { parseSplit, toBps } from "../dist/launch.js";

test("parseSplit reads chain:percent:address", () => {
  const s = parseSplit("btc:50:bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq, SOL:50:7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU");
  assert.deepEqual(s.map((x) => [x.chain, x.pct]), [["btc", 50], ["sol", 50]]);
});
test("toBps always totals 10,000 for thirds", () => {
  assert.equal(toBps([{ pct: 33.33 }, { pct: 33.33 }, { pct: 33.34 }]).reduce((a, b) => a + b), 10000);
  assert.equal(toBps([{ pct: 33.33 }, { pct: 33.33 }, { pct: 33.33 }]).reduce((a, b) => a + b), 10000);
});
test("toBps leaves a real mismatch for the split check", () => {
  assert.notEqual(toBps([{ pct: 50 }, { pct: 40 }]).reduce((a, b) => a + b), 10000);
});
