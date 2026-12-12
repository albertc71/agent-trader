import assert from "node:assert/strict";
import test from "node:test";
import { filterRows } from "../src/panel/filter.ts";

test("stock and kind select exactly the matching rows in order, including repeats and events without a stock", () => {
  const stocks = ["AAPL", "MSFT", null];
  const kinds = ["error", "order"];
  const choices = stocks.flatMap(symbol => kinds.map(kind => ({ symbol, kind })));
  for (let size = 0; size <= 4; size++) {
    for (let code = 0; code < choices.length ** size; code++) {
      const rows = Array.from({ length: size }, (_, i) => ({ ...choices[Math.floor(code / choices.length ** i) % choices.length], i }));
      for (const stock of ["", "AAPL", "MSFT", "NVDA"]) {
        const forStock = stock ? rows.filter(row => row.symbol === stock) : rows;
        assert.deepEqual(filterRows(rows, { stock, kind: "" }, row => row.symbol), forStock);
        for (const kind of ["", ...kinds, "approval"]) {
          const expected = kind ? forStock.filter(row => row.kind === kind) : forStock;
          assert.deepEqual(filterRows(rows, { stock, kind }, row => row.symbol, row => row.kind), expected);
        }
      }
    }
  }
});
