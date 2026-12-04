import { expect, mock, test } from "bun:test";
import { createSourceCommandTestUnitOfWork } from "@backend/directory/admin/__tests__/source-command-fixture";
import { BadRequestError } from "@backend/platform/runtime/errors";
import { captureRejection } from "@iam/test-support/assertions";
import { bindCustomAttributeDefinitionParticipants, createCustomAttributeDefinitionCommands } from "../admin-commands";
import type { DefinitionChanges, DefinitionRecord } from "../internal/postgres";

const context = { actorType: "admin" } as const;
const option = { code: "west", displayName: "West", enabled: true };
const definition = {
  createTime: new Date(0),
  updateTime: new Date(0),
  id: 1,
  entityType: "organization",
  code: "region",
  valueType: "single_select",
  displayName: "Region",
  enabled: true,
  description: null,
  orderNum: 0,
  options: [option],
} satisfies DefinitionRecord & { createTime: Date; updateTime: Date };

function fixture() {
  const insert = mock(async () => definition);
  const update = mock(async (_id: number, patch: DefinitionChanges) => ({ ...definition, ...patch }));
  const recordAuditLog = mock(async () => {});
  const userChanges = mock(async (_changes: unknown) => {});
  const organizationChanges = mock(async (_changes: unknown) => {});
  const service = createCustomAttributeDefinitionCommands(
    {
      uow: createSourceCommandTestUnitOfWork(),
      recordUserDocumentChanges: async (_tx, changes) => userChanges(changes),
      recordOrganizationDocumentChanges: async (_tx, changes) => organizationChanges(changes),
    },
    (tx, source) => {
      const participants = bindCustomAttributeDefinitionParticipants(tx, source);
      return {
        ...participants,
        definitions: { ...participants.definitions, insert, update, lock: async () => definition },
        audit: { recordAuditLog },
      };
    },
  );
  return { service, insert, update, recordAuditLog, userChanges, organizationChanges };
}

test("rejects duplicate option codes without inserting a definition", async () => {
  const { service, insert, recordAuditLog } = fixture();
  const { id, enabled, ...input } = definition;
  expect(await captureRejection(service.create({ ...input, options: [option, option] }, context))).toBeInstanceOf(
    BadRequestError,
  );
  expect(insert).not.toHaveBeenCalled();
  expect(recordAuditLog).not.toHaveBeenCalled();
});

test("preserves omitted options when adding another option and omits writes on a same-value update", async () => {
  const { service, update, recordAuditLog } = fixture();
  const key = { entityType: definition.entityType, code: definition.code };
  expect(await service.update({ ...key, patch: { options: [option] } }, context)).toEqual({
    changed: false,
    result: null,
  });
  expect(update).not.toHaveBeenCalled();
  expect(recordAuditLog).not.toHaveBeenCalled();

  const east = { code: "east", displayName: "East", enabled: true };
  await service.update({ ...key, patch: { options: [east] } }, context);
  expect(update).toHaveBeenCalledWith(definition.id, { options: [option, east] });
  expect(recordAuditLog).toHaveBeenCalledWith(
    expect.objectContaining({
      action: "admin.custom_attribute_definition.update",
      details: expect.objectContaining({ optionActions: [{ optionCode: "east", action: "add" }] }),
    }),
  );
});

test("disabling an organization definition dirties both projections", async () => {
  const { service, userChanges, organizationChanges } = fixture();
  await service.setEnabled({ entityType: "organization", code: "region", enabled: false }, context);
  const change = { kind: "custom-attribute-definition", attributeCode: "region" };
  expect(userChanges).toHaveBeenCalledWith([{ ...change, entityType: "organization" }]);
  expect(organizationChanges).toHaveBeenCalledWith([change]);
});
