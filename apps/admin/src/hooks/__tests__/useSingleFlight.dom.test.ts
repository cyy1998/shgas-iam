import { act, renderHook } from "@testing-library/react";
import { expect, it } from "vitest";
import { useSingleFlight } from "../useSingleFlight";

it("reports activity and rejects concurrent acquisitions before rerender", () => {
  const { result } = renderHook(useSingleFlight);
  expect(result.current.active).toBe(false);

  let release: (() => void) | undefined;
  act(() => {
    release = result.current.tryAcquire();
    expect(release).toBeTypeOf("function");
    expect(result.current.tryAcquire()).toBeUndefined();
  });
  expect(result.current.active).toBe(true);

  act(() => release?.());
  expect(result.current.active).toBe(false);
});

it("keeps a later acquisition active when an old release is called again", () => {
  const { result } = renderHook(useSingleFlight);
  let release: (() => void) | undefined;
  let releaseAgain: (() => void) | undefined;
  act(() => {
    release = result.current.tryAcquire();
    release?.();
    releaseAgain = result.current.tryAcquire();
  });
  expect(releaseAgain).toBeTypeOf("function");

  act(() => release?.());
  expect(result.current.active).toBe(true);
  expect(result.current.tryAcquire()).toBeUndefined();

  act(() => releaseAgain?.());
  expect(result.current.active).toBe(false);
});
