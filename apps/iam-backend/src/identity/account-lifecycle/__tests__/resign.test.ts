import { expect, mock, test } from "bun:test";
import { unexpectedTestCall } from "@backend/directory/admin/__tests__/source-command-fixture";
import { UserNotFoundError } from "@backend/directory/domain/user";
import { captureRejection } from "@iam/test-support/assertions";
import { createResignUser } from "../admin-commands";

test("a missing target stops resignation before Subject Access or transaction work", async () => {
  const run = mock(unexpectedTestCall);
  const transaction = mock(unexpectedTestCall);
  const useCase = createResignUser({
    clock: { nowDate: unexpectedTestCall },
    sessionRevocation: { prepareUserSessionRevocation: unexpectedTestCall },
    subjectAccessLifecycle: { run },
    uow: { transaction },
    recordUserDocumentChanges: unexpectedTestCall,
    userReader: {
      getUserByUsernameForAdmin: async () => null,
      getAnyUserByUsername: unexpectedTestCall,
      getOpenEmploymentOrganizationIdsByUserId: unexpectedTestCall,
      getEndedEmploymentOrganizationIdsByUserId: unexpectedTestCall,
    },
  });
  expect(await captureRejection(useCase.execute({ username: "missing" }))).toBeInstanceOf(UserNotFoundError);
  expect(run).not.toHaveBeenCalled();
  expect(transaction).not.toHaveBeenCalled();
});
