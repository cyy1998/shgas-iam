import { expect, test } from "bun:test";
import { paginate } from "../paginate";

test("clamps an out-of-range page to the last partial page without reordering items", () => {
  const items = ["first", "second", "third"];
  expect(paginate(items, { conditions: null, pageNum: 9, pageSize: 2 })).toEqual({
    result: ["third"],
    total: 3,
    pageNum: 2,
    pageSize: 2,
    pages: 2,
  });
  expect(items).toEqual(["first", "second", "third"]);
});

test("reports one page for empty input and caps the requested page size", () => {
  expect(paginate([], { conditions: null, pageNum: 3, pageSize: 1000 })).toEqual({
    result: [],
    total: 0,
    pageNum: 1,
    pageSize: 100,
    pages: 1,
  });
});
