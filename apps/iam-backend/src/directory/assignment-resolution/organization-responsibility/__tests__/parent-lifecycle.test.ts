import { expect, test } from "bun:test";
import { OrganizationHasOpenResponsibilityAssignmentError } from "@backend/directory/domain/organization";
import { captureRejection } from "@iam/test-support/assertions";
import { createOrganizationResponsibilityParentLifecycleGuard } from "../parent-lifecycle";

test("the parent lifecycle guard rejects only a subtree with an open assignment", async () => {
  const guard = createOrganizationResponsibilityParentLifecycleGuard({
    async hasOpenAssignmentTargetingOrganizationSubtree(id) {
      return id === 5;
    },
  });

  await guard.assertNoOpenAssignmentsTargetingOrganizationSubtree({ organizationId: 9 });
  const error = await captureRejection(
    guard.assertNoOpenAssignmentsTargetingOrganizationSubtree({ organizationId: 5 }),
  );
  expect(error).toBeInstanceOf(OrganizationHasOpenResponsibilityAssignmentError);
});
