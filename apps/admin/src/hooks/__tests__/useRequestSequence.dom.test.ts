import { renderHook } from "@testing-library/react";
import { expect, it } from "vitest";
import { useRequestSequence } from "../useRequestSequence";

it("tracks a pending request across renders and invalidates it on unmount", () => {
  const { result, rerender, unmount } = renderHook(useRequestSequence);
  const first = result.current.start();
  rerender();
  const second = result.current.start();

  expect(first.isCurrent()).toBe(false);
  expect(second.isCurrent()).toBe(true);
  unmount();
  expect(second.isCurrent()).toBe(false);
});
