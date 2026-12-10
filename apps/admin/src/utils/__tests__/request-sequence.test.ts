import { expect, it } from "vitest";
import { createRequestSequence } from "../request-sequence";

it("accepts only the newest request in each sequence", () => {
  const sequence = createRequestSequence();
  const first = sequence.start();
  const independent = createRequestSequence().start();
  expect(first.isCurrent()).toBe(true);

  const second = sequence.start();

  expect(first.isCurrent()).toBe(false);
  expect(second.isCurrent()).toBe(true);
  expect(independent.isCurrent()).toBe(true);
});

it("keeps invalidated requests stale when the sequence starts again", () => {
  const sequence = createRequestSequence();
  const canceled = sequence.start();

  sequence.invalidate();
  expect(canceled.isCurrent()).toBe(false);

  const next = sequence.start();
  expect(canceled.isCurrent()).toBe(false);
  expect(next.isCurrent()).toBe(true);
});
