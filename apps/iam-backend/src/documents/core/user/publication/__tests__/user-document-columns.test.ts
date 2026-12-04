import { describe, expect, test } from "bun:test";
import { OrganizationResponsibilityTypeCode } from "@iam/contracts-core";
import { organization, publication, publicationRow } from "../../__tests__/document-fixture";
import { clientRoleBucketKey, type PublishedUserDocument } from "../../document";
import { parsePublishedUserDocumentRow, userDocumentPublicationValues } from "../user-document-columns";

type LivePublishedUserDocument = PublishedUserDocument & {
  document: NonNullable<PublishedUserDocument["document"]>;
};

function richPublication(): LivePublishedUserDocument {
  const base = publication(1, "7");
  return {
    ...base,
    document: {
      ...base.document,
      employments: [
        {
          isPrimary: true,
          organization: organization("HQ"),
          position: { code: "ENG", name: "Engineer" },
          responsibilities: [
            {
              type: { code: OrganizationResponsibilityTypeCode.Head, name: "负责人" },
              targetOrganization: { ...organization("TARGET-A"), customAttributes: { level: 1 } },
            },
            {
              type: { code: OrganizationResponsibilityTypeCode.Supervising, name: "分管领导" },
              targetOrganization: { ...organization("TARGET-B"), customAttributes: { active: false } },
            },
          ],
          clientRoles: { [clientRoleBucketKey("portal")]: ["portal:read"] },
          globalRoles: ["global:reader"],
        },
      ],
    },
  };
}

describe("userDocumentPublicationValues & parsePublishedUserDocumentRow", () => {
  test("accepts 64 non-BMP Unicode code points in client code and rejects 65 code points", () => {
    const validEmojiCode = "🚀".repeat(64);
    const overlongEmojiCode = "🚀".repeat(65);
    const base = richPublication();
    const valid = {
      ...base,
      document: {
        ...base.document,
        employments: [
          {
            ...base.document.employments[0]!,
            clientRoles: { [clientRoleBucketKey(validEmojiCode)]: ["emoji:read"] },
          },
        ],
      },
    };
    const values = userDocumentPublicationValues(valid);
    const roundTrip = parsePublishedUserDocumentRow({ ...values, jsonNullsAbsent: true });
    expect(roundTrip.document?.employments[0]?.clientRoles).toEqual({
      [clientRoleBucketKey(validEmojiCode)]: ["emoji:read"],
    });

    const invalid = {
      ...base,
      document: {
        ...base.document,
        employments: [
          {
            ...base.document.employments[0]!,
            clientRoles: { [clientRoleBucketKey(overlongEmojiCode)]: ["emoji:read"] },
          },
        ],
      },
    };
    expect(() => userDocumentPublicationValues(invalid)).toThrow();
  });

  test("rejects unprefixed __proto__ role bucket key, mismatched bucket lengths, and all-empty client buckets", () => {
    const row = publicationRow(richPublication());
    const protoClients = JSON.parse('{"__proto__":[["portal:read"]]}');

    expect(() =>
      parsePublishedUserDocumentRow({
        ...row,
        employmentRoles: { global: [["global:reader"]], clients: protoClients },
      }),
    ).toThrow();

    expect(() =>
      parsePublishedUserDocumentRow({
        ...row,
        employmentRoles: { global: [["global:reader"]], clients: { "c:portal": [[], []] } },
      }),
    ).toThrow();

    expect(() =>
      parsePublishedUserDocumentRow({
        ...row,
        employmentRoles: { global: [["global:reader"]], clients: { "c:portal": [[]] } },
      }),
    ).toThrow();
  });

  test("rejects negative, out-of-range, duplicate, unsorted, and empty responsibility_target_org_attrs", () => {
    const row = publicationRow(richPublication());
    const badPayloads = [
      [{ employmentIndex: -1, responsibilityIndex: 0, customAttributes: { a: 1 } }],
      [{ employmentIndex: 0, responsibilityIndex: 9, customAttributes: { a: 1 } }],
      [
        { employmentIndex: 0, responsibilityIndex: 0, customAttributes: { a: 1 } },
        { employmentIndex: 0, responsibilityIndex: 0, customAttributes: { b: 2 } },
      ],
      [
        { employmentIndex: 0, responsibilityIndex: 1, customAttributes: { a: 1 } },
        { employmentIndex: 0, responsibilityIndex: 0, customAttributes: { b: 2 } },
      ],
      [{ employmentIndex: 0, responsibilityIndex: 0, customAttributes: {} }],
      [],
    ];

    for (const responsibilityTargetOrgAttrs of badPayloads) {
      expect(() => parsePublishedUserDocumentRow({ ...row, responsibilityTargetOrgAttrs })).toThrow();
    }
  });

  test("rejects jsonNullsAbsent=false and orgPathCodes drift, and never mutates publicEmployments", () => {
    const row = publicationRow(richPublication());
    expect(() => parsePublishedUserDocumentRow({ ...row, jsonNullsAbsent: false })).toThrow();
    expect(() => parsePublishedUserDocumentRow({ ...row, orgPathCodes: ["DRIFT"] })).toThrow();

    const publicEmployments = row.publicEmployments as Array<{
      responsibilities: Array<{ targetOrganization: Record<string, unknown> }>;
    }>;
    const restored = parsePublishedUserDocumentRow(row);
    expect(restored.document?.employments[0]?.responsibilities[0]?.targetOrganization.customAttributes).toEqual({
      level: 1,
    });
    expect(publicEmployments[0]?.responsibilities[0]?.targetOrganization).not.toHaveProperty("customAttributes");
  });
});
