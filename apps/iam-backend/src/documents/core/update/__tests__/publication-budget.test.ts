import { expect, test } from "bun:test";
import { DEFAULT_DOCUMENT_PUBLICATION_LOCK_TIMEOUT_MS } from "../index";

test("document publication defaults to a five-second row lock budget", () => {
  expect(DEFAULT_DOCUMENT_PUBLICATION_LOCK_TIMEOUT_MS).toBe(5_000);
});
