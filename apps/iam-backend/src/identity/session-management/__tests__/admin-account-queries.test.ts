import { expect, mock, test } from "bun:test";
import { UserNotFoundError } from "@backend/directory/domain/user";
import { createSubjectAccessOperations, SubjectAccessPermissionRequiredError } from "@backend/identity/subject-access";
import { captureRejection } from "@iam/test-support/assertions";
import { createAdminAccountQueries } from "../admin-queries";

const subjectIdentifier = "00000000-0000-4000-8000-000000000001";
const identity = { id: 1, username: "admin", name: "Admin" };
const activeEmployments = [
  { id: 10, organizationId: 100, hasValidCarrier: true },
  { id: 20, organizationId: 200, hasValidCarrier: true },
];
const account = { ...identity, activeEmployments };
const hrRole = { id: 3, roleCode: "iam:hr-admin", roleName: "HR Admin", clientId: 5, clientCode: "iam-admin" };
const globalRole = { id: 4, roleCode: "global:reader", roleName: "Reader", clientId: null, clientCode: null };

function createOperation() {
  return createSubjectAccessOperations({
    store: { read: async () => ({ kind: "present", enabled: true, accessVersion: 1 }) },
  }).createOperation();
}

test("permitted Admin actor reads require an active operation before lookup and at delivery", async () => {
  const operation = createOperation();
  const loadIdentity = mock(async () => account);
  const resolveEffectiveRoleDetails = mock(async () => {
    operation.close();
    return new Map([[10, [hrRole]]]);
  });
  const queries = createAdminAccountQueries({
    getPermittedAdminActorIdentityBySubjectIdentifier: loadIdentity,
    roleAssignmentResolver: { resolveEffectiveRoleDetails },
  });
  const read = () => queries.getUserDetailForPermittedAdmin(operation, subjectIdentifier);

  expect(await captureRejection(read())).toBeInstanceOf(SubjectAccessPermissionRequiredError);
  expect(loadIdentity).not.toHaveBeenCalled();

  await operation.acquireForLogin(subjectIdentifier);
  expect(await captureRejection(read())).toBeInstanceOf(SubjectAccessPermissionRequiredError);
  expect(loadIdentity).toHaveBeenCalledTimes(1);
  expect(resolveEffectiveRoleDetails).toHaveBeenCalledTimes(1);
});

test("projects unique actor roles and keeps each carrier's role ownership", async () => {
  const operation = createOperation();
  const resolveEffectiveRoleDetails = mock(
    async () =>
      new Map([
        [10, [hrRole]],
        [20, [globalRole, hrRole]],
      ]),
  );
  const queries = createAdminAccountQueries({
    getPermittedAdminActorIdentityBySubjectIdentifier: async () => account,
    roleAssignmentResolver: { resolveEffectiveRoleDetails },
  });

  await operation.acquireForLogin(subjectIdentifier);
  expect(await queries.getUserDetailForPermittedAdmin(operation, subjectIdentifier)).toEqual({
    ...identity,
    roles: ["iam:hr-admin", "global:reader"],
    activeEmploymentRoles: [
      { organizationId: 100, roles: [{ roleCode: "iam:hr-admin", clientCode: "iam-admin" }] },
      {
        organizationId: 200,
        roles: [
          { roleCode: "global:reader", clientCode: null },
          { roleCode: "iam:hr-admin", clientCode: "iam-admin" },
        ],
      },
    ],
  });
  expect(resolveEffectiveRoleDetails).toHaveBeenCalledWith({ employmentIds: [10, 20] });
});

test("skips role resolution for an actor without active employments and rejects a missing actor", async () => {
  const operation = createOperation();
  const loadIdentity = mock(async (): Promise<typeof account | null> => ({ ...identity, activeEmployments: [] }));
  const resolveEffectiveRoleDetails = mock(async () => new Map());
  const queries = createAdminAccountQueries({
    getPermittedAdminActorIdentityBySubjectIdentifier: loadIdentity,
    roleAssignmentResolver: { resolveEffectiveRoleDetails },
  });

  await operation.acquireForLogin(subjectIdentifier);
  expect(await queries.getUserDetailForPermittedAdmin(operation, subjectIdentifier)).toEqual({
    ...identity,
    roles: [],
    activeEmploymentRoles: [],
  });
  loadIdentity.mockResolvedValue(null);
  expect(await captureRejection(queries.getUserDetailForPermittedAdmin(operation, subjectIdentifier))).toBeInstanceOf(
    UserNotFoundError,
  );
  expect(resolveEffectiveRoleDetails).not.toHaveBeenCalled();
});

test("excludes roles from invalid carrier organizations while preserving activeEmploymentRoles for HR fail-closed", async () => {
  const operation = createOperation();
  const fullAdminRole = { id: 5, roleCode: "iam:admin", roleName: "Admin", clientId: 5, clientCode: "iam-admin" };
  const queries = createAdminAccountQueries({
    getPermittedAdminActorIdentityBySubjectIdentifier: async () => ({
      ...identity,
      activeEmployments: [
        { id: 10, organizationId: 100, hasValidCarrier: false },
        { id: 20, organizationId: 200, hasValidCarrier: true },
      ],
    }),
    roleAssignmentResolver: {
      resolveEffectiveRoleDetails: async () =>
        new Map([
          [10, [fullAdminRole, hrRole]],
          [20, [globalRole]],
        ]),
    },
  });

  await operation.acquireForLogin(subjectIdentifier);
  expect(await queries.getUserDetailForPermittedAdmin(operation, subjectIdentifier)).toEqual({
    ...identity,
    roles: ["global:reader"],
    activeEmploymentRoles: [
      {
        organizationId: 100,
        roles: [
          { roleCode: "iam:admin", clientCode: "iam-admin" },
          { roleCode: "iam:hr-admin", clientCode: "iam-admin" },
        ],
      },
      { organizationId: 200, roles: [{ roleCode: "global:reader", clientCode: null }] },
    ],
  });
});
