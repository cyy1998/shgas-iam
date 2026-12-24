import { expect, mock, test } from "bun:test";
import { UserNotFoundError } from "@backend/directory/domain/user";
import { captureRejection } from "@iam/test-support/assertions";
import { resolveAdminActor } from "../admin-queries";

const identity = { id: 1, username: "admin", name: "Admin" };
const activeEmployments = [
  { id: 10, organizationId: 100, hasValidCarrier: true },
  { id: 20, organizationId: 200, hasValidCarrier: true },
];
const account = { ...identity, activeEmployments };
const hrRole = { id: 3, roleCode: "iam:hr-admin", roleName: "HR Admin", clientId: 5, clientCode: "iam-admin" };
const globalRole = { id: 4, roleCode: "global:reader", roleName: "Reader", clientId: null, clientCode: null };

test("projects unique actor roles and keeps each carrier's role ownership", async () => {
  const resolveEffectiveRoleDetails = mock(
    async () =>
      new Map([
        [10, [hrRole]],
        [20, [globalRole, hrRole]],
      ]),
  );
  expect(await resolveAdminActor(account, resolveEffectiveRoleDetails)).toEqual({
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
  const resolveEffectiveRoleDetails = mock(async () => new Map());
  expect(await resolveAdminActor({ ...identity, activeEmployments: [] }, resolveEffectiveRoleDetails)).toEqual({
    ...identity,
    roles: [],
    activeEmploymentRoles: [],
  });
  expect(await captureRejection(resolveAdminActor(null, resolveEffectiveRoleDetails))).toBeInstanceOf(
    UserNotFoundError,
  );
  expect(resolveEffectiveRoleDetails).not.toHaveBeenCalled();
});

test("excludes roles from invalid carrier organizations while preserving activeEmploymentRoles for HR fail-closed", async () => {
  const fullAdminRole = { id: 5, roleCode: "iam:admin", roleName: "Admin", clientId: 5, clientCode: "iam-admin" };
  const actor = await resolveAdminActor(
    {
      ...identity,
      activeEmployments: [
        { id: 10, organizationId: 100, hasValidCarrier: false },
        { id: 20, organizationId: 200, hasValidCarrier: true },
      ],
    },
    async () =>
      new Map([
        [10, [fullAdminRole, hrRole]],
        [20, [globalRole]],
      ]),
  );
  expect(actor).toEqual({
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
