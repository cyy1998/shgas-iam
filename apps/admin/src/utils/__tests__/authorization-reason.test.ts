import { expect, it } from "vitest";
import { getAdminAuthorizationReasonText } from "../authorization-reason";

it("returns no explanation when no authorization reason is supplied", () => {
  expect(getAdminAuthorizationReasonText(null)).toBeNull();
});
