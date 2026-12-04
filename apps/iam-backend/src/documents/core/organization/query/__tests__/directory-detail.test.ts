import { expect, test } from "bun:test";
import { OrganizationDocumentSchema, OrganizationStatus, OrganizationType } from "@iam/contracts-core";
import { parseOrganizationDocumentRow } from "../../columns";
import { createOrganizationDocumentQueryService } from "../organization-document.service";

test("directory detail and search expose the same published paused organization and strip storage fields", async () => {
  const document = {
    code: "ROOT",
    name: "Published name",
    type: OrganizationType.Department,
    level: 1,
    status: OrganizationStatus.Pause,
    isVirtual: false,
    isEntity: true,
    path: [{ code: "ROOT", name: "Published name", type: OrganizationType.Department, level: 1, distanceToTarget: 0 }],
  };
  const row = {
    ...document,
    organizationId: 42,
    schemaVersion: 2,
    sourceVersion: "1",
    searchVisible: true,
    rebuiltAt: new Date(),
    pathCodes: ["ROOT"],
    customAttributes: null,
    attributesPresent: false,
    pathJsonNullAbsent: true,
  };
  const query = createOrganizationDocumentQueryService({
    repository: {
      async searchCurrentDocuments() {
        return { rows: [row], total: 1 };
      },
      async getCurrentDocumentByCode() {
        return row;
      },
    },
  });
  const result = await query.getByCode("ROOT");
  const matches = await query.search({
    select: Object.keys(OrganizationDocumentSchema.shape),
    filter: { field: "code", op: "eq", value: "ROOT" },
  });
  expect(matches.items).toEqual([result]);
  expect(matches.items[0]?.path).toBe(document.path);
  expect(result).not.toHaveProperty("id");
  expect(result.path[0]).not.toHaveProperty("id");
  expect(result.status).toBe(OrganizationStatus.Pause);
  expect(() =>
    parseOrganizationDocumentRow({
      ...row,
      searchVisible: false,
      code: null,
      name: null,
      type: null,
      level: null,
      status: null,
      isVirtual: null,
      isEntity: null,
      path: null,
      pathCodes: null,
      customAttributes: null,
      attributesPresent: false,
      pathJsonNullAbsent: false,
    }),
  ).toThrow();
});
