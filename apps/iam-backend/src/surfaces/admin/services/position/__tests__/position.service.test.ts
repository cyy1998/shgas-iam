import { expect, mock, test } from "bun:test";
import { createImmediateUnitOfWork } from "@backend/surfaces/admin/testing/fakes";
import { PositionStatus } from "@iam/contracts-core";
import { captureRejection } from "@iam/test-support/assertions";
import { PositionCreateDtoSchema } from "../position.schema";
import { createPositionService } from "../position.service";

test.each(["create", "update", "delete"] as const)(
  "a zero-row Position %s skips success audit and document invalidation",
  async (command) => {
    const date = new Date("2026-01-01");
    const lockPositionByCode = async () => ({
      id: 1,
      posCode: "DEV",
      posName: "Developer",
      status: PositionStatus.Enable,
      description: null,
      customAttributes: {},
      isDelete: false,
      createTime: date,
      updateTime: date,
    });
    const noRow = mock(async () => null);
    const recordAuditLog = mock(async () => {});
    const recordChanges = mock(async () => {});
    const service = createPositionService({
      positionRepository: {
        getPositionDetailByCode: async () => null,
        searchPositionsFuzzy: () => {
          throw new Error("Unexpected position search");
        },
      },
      customAttributeDefinitions: { list: async () => [] },
      uow: createImmediateUnitOfWork({
        positionRepository: {
          lockPositionByCode,
          setPosition: noRow,
          updatePositionByCode: noRow,
          softDeletePositionByCode: noRow,
          countOpenEmploymentsByPosCode: async () => 0,
        },
        customAttributeDefinitions: { lockForValues: async () => [] },
        auditService: { recordAuditLog },
        userDocumentInvalidation: { recordChanges },
      }),
    });
    const commands = {
      create: () => service.setPosition({ posCode: "NEW", posName: "New", status: PositionStatus.Enable }),
      update: () => service.updatePosition("DEV", { posName: "Changed" }),
      delete: () => service.deletePosition("DEV"),
    };
    expect(await captureRejection(commands[command]())).toBeInstanceOf(Error);
    expect(noRow).toHaveBeenCalledTimes(1);
    expect(recordAuditLog).not.toHaveBeenCalled();
    expect(recordChanges).not.toHaveBeenCalled();
  },
);

test("position writes trim identifiers and names and enforce the 64/128 character limits", () => {
  const posCode = "C".repeat(64);
  const posName = "N".repeat(128);
  const valid = { posCode, posName, status: PositionStatus.Enable };
  expect(PositionCreateDtoSchema.parse({ ...valid, posCode: ` ${posCode} `, posName: ` ${posName} ` })).toEqual(valid);
  for (const patch of [{ posCode: " " }, { posName: " " }, { posCode: `${posCode}C` }, { posName: `${posName}N` }]) {
    expect(PositionCreateDtoSchema.safeParse({ ...valid, ...patch }).success).toBe(false);
  }
});
