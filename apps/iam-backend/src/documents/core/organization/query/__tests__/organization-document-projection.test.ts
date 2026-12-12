import { expect, test } from "bun:test";
import { OrganizationDocumentSchema, OrganizationStatus, OrganizationType } from "@iam/contracts-core";
import { organizationDocumentSelection } from "@iam/contracts-directory";
import { parseOrganizationDocumentRow } from "../../columns";
import { projectOrganizationFields } from "../organization-document.projection";

test("a complete organization projection reuses the public path and strips storage fields", () => {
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
  const plan = organizationDocumentSelection.compileSelection(Object.keys(OrganizationDocumentSchema.shape));
  const result = projectOrganizationFields(row, plan);
  expect(result).toEqual(document);
  expect(result.path).toBe(document.path);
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
