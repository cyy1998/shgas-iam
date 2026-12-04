import { expect, test } from "bun:test";
import { OrganizationNotFoundError } from "@backend/directory/domain/organization";
import { captureRejection } from "@iam/test-support/assertions";
import { createOrganizationService } from "../organization.service";

test("a missing source organization returns null from find and a domain error from get", async () => {
  const service = createOrganizationService({
    organizationRepository: { getOrganizationByCode: async () => null },
    uow: {
      async transaction() {
        throw new Error("source reads must not open a transaction");
      },
    },
  });

  expect(await service.findOrganizationByCode("MISSING")).toBeNull();
  const failure = await captureRejection(service.getOrganizationByCode("MISSING"));
  expect(failure).toBeInstanceOf(OrganizationNotFoundError);
});
