import { act, renderHook } from "@testing-library/react";
import { expect, it } from "vitest";
import { useKeyedLock } from "../useKeyedLock";

it("rejects duplicate acquisitions before rerender while allowing independent keys", () => {
  const { result } = renderHook(() => useKeyedLock<number>());

  let releaseFirst: (() => void) | undefined;
  act(() => {
    releaseFirst = result.current.tryAcquire(1);
    expect(releaseFirst).toBeTypeOf("function");
    expect(result.current.tryAcquire(1)).toBeUndefined();
    expect(result.current.tryAcquire(2)).toBeTypeOf("function");
  });

  expect(result.current.isLocked(1)).toBe(true);
  expect(result.current.isLocked(2)).toBe(true);
  act(() => releaseFirst?.());
  expect(result.current.isLocked(1)).toBe(false);
  expect(result.current.isLocked(2)).toBe(true);
});

it("does not let an old release unlock a later acquisition of the same key", () => {
  const { result } = renderHook(() => useKeyedLock<string>());
  let release: (() => void) | undefined;
  act(() => {
    release = result.current.tryAcquire("save");
  });
  act(() => release?.());

  let releaseAgain: (() => void) | undefined;
  act(() => {
    releaseAgain = result.current.tryAcquire("save");
  });
  expect(releaseAgain).toBeTypeOf("function");
  act(() => release?.());
  expect(result.current.isLocked("save")).toBe(true);

  act(() => releaseAgain?.());
  expect(result.current.isLocked("save")).toBe(false);
});
