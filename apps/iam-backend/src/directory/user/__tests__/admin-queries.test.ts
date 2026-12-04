import { expect, mock, test } from "bun:test";
import { unexpectedTestCall } from "@backend/directory/admin/__tests__/source-command-fixture";
import { UserNotFoundError } from "@backend/directory/domain/user";
import { captureRejection } from "@iam/test-support/assertions";
import { createAdminUserQueries } from "../admin-queries";

function fixture(target: null) {
  const resolveEffectiveRoles = mock(unexpectedTestCall);
  const service = createAdminUserQueries({
    userRepository: {
      getUserByUsernameForAdmin: async () => target,
      listWecomExternalBindings: unexpectedTestCall,
      searchUsersFuzzyPaged: unexpectedTestCall,
    },
    customAttributeDefinitions: { list: unexpectedTestCall },
    employmentRepository: { getAllEmploymentsByUserIdForAdmin: unexpectedTestCall },
    roleAssignmentResolver: { resolveEffectiveRoles },
    roleRepository: { getRoleNamesByIds: unexpectedTestCall },
  });
  return { service, resolveEffectiveRoles };
}

test("returns User not found before resolving effective roles", async () => {
  const { service, resolveEffectiveRoles } = fixture(null);
  expect(await captureRejection(service.getUserDetailByUsernameForAdmin("missing"))).toBeInstanceOf(UserNotFoundError);
  expect(resolveEffectiveRoles).not.toHaveBeenCalled();
});
