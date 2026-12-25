import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_ORDER_RULES, batches, checkOrderRules } from "../src/orders.ts";

const rules = { maxPerTransaction: 3, maxTransactionsPerCycle: 2, scanSize: 200 };

test("fills are split into transactions, and the overflow waits", () => {
  assert.deepEqual(batches([], rules), { send: [], deferred: 0 });
  assert.deepEqual(batches([1, 2], rules), { send: [[1, 2]], deferred: 0 });
  assert.deepEqual(batches([1, 2, 3, 4], rules), { send: [[1, 2, 3], [4]], deferred: 0 });
  assert.deepEqual(batches([1, 2, 3, 4, 5, 6, 7, 8], rules), { send: [[1, 2, 3], [4, 5, 6]], deferred: 2 });
});

test("order rules must be whole and positive", () => {
  checkOrderRules(DEFAULT_ORDER_RULES);
  assert.throws(() => checkOrderRules({ ...rules, maxPerTransaction: 0 }), /maxPerTransaction/);
  assert.throws(() => checkOrderRules({ ...rules, scanSize: 1.5 }), /scanSize/);
});
