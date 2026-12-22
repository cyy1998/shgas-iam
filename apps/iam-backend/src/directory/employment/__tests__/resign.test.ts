import { expect, mock, test } from "bun:test";
import { unexpectedTestCall } from "@backend/directory/admin/__tests__/source-command-fixture";
import { UserNotFoundError } from "@backend/directory/domain/user";
import { captureRejection } from "@iam/test-support/assertions";
import { createResignUser } from "../internal/resign";

test("a missing target stops resignation before Subject Access or transaction work", async () => {
  const transaction = mock(unexpectedTestCall);
  const useCase = createResignUser({
    clock: { nowDate: unexpectedTestCall },
    uow: { transaction },
    revokeAllUserSessions: unexpectedTestCall,
    recordUserDocumentChanges: unexpectedTestCall,
    userReader: {
      getUserByUsernameForAdmin: async () => null,
      getAnyUserByUsername: unexpectedTestCall,
      getResignationEmploymentOrganizations: unexpectedTestCall,
    },
  });
  expect(await captureRejection(useCase.execute({ username: "missing" }))).toBeInstanceOf(UserNotFoundError);
  expect(transaction).not.toHaveBeenCalled();
});
