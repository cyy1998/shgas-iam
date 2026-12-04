import { expect, test } from "bun:test";
import { OrganizationNotFoundError } from "@backend/directory/domain/organization";
import { createInternalOrganizationQueries } from "@backend/directory/organization/internal-queries";
import { captureRejection } from "@iam/test-support/assertions";

test("a missing source organization returns null from find and a domain error from get", async () => {
  const service = createInternalOrganizationQueries(async () => null);

  expect(await service.findOrganizationByCode("MISSING")).toBeNull();
  const failure = await captureRejection(service.getOrganizationByCode("MISSING"));
  expect(failure).toBeInstanceOf(OrganizationNotFoundError);
});
