import { expect, mock, test } from "bun:test";
import { unexpectedTestCall } from "@admin-api/test/fakes";
import { UserNotFoundError } from "@iam/domain/user";
import { captureRejection } from "@iam/test-support/assertions";
import { createResignUserUseCase } from "../resign-user.use-case";

test("a missing target stops resignation before Subject Access or transaction work", async () => {
  const run = mock(unexpectedTestCall);
  const transaction = mock(unexpectedTestCall);
  const useCase = createResignUserUseCase({
    clock: { nowDate: unexpectedTestCall },
    sessionRevocation: { prepareUserSessionRevocation: unexpectedTestCall },
    subjectAccessLifecycle: { run },
    uow: { transaction },
    userReader: {
      getUserByUsernameForAdmin: async () => null,
      getUserByUsernameIncludingDeletedForAuthorization: unexpectedTestCall,
      getOpenEmploymentOrganizationIdsByUserId: unexpectedTestCall,
      getEndedEmploymentOrganizationIdsByUserId: unexpectedTestCall,
    },
  });
  expect(await captureRejection(useCase.execute({ username: "missing" }))).toBeInstanceOf(UserNotFoundError);
  expect(run).not.toHaveBeenCalled();
  expect(transaction).not.toHaveBeenCalled();
});
