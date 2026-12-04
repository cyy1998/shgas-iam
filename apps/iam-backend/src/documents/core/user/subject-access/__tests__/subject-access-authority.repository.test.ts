import { expect, mock, test } from "bun:test";
import { UserDocumentWorkStatus } from "@backend/platform/db/schema/public";
import { UserStatus } from "@iam/contracts-core";
import { publication, publicationRow } from "../../__tests__/document-fixture";
import { createSubjectAccessAuthorityRepository } from "../subject-access-authority.repository";

const { subjectIdentifier } = publication();
const row = {
  publication: publicationRow(publication(1, "7")),
  accountStatus: UserStatus.Enable,
  accountDeleted: false,
  requiredVersion: "7",
  rebuildStatus: UserDocumentWorkStatus.Processed,
  sourcePending: false,
};

test.each([
  ["document missing", { ...row, publication: null }],
  ["version mismatch", { ...row, requiredVersion: "8" }],
  ["Facts invalid", { ...row, publication: { ...row.publication, publicEmployments: "legacy" } }],
  ["account missing", undefined],
])("keeps Facts not-current when %s", async (_, authorityRow) => {
  const publish = mock(async () => ({ status: "published" as const }));
  const query = {
    from: () => query,
    leftJoin: () => query,
    where: () => query,
    limit: async () => (authorityRow ? [authorityRow] : []),
  };
  const authority = createSubjectAccessAuthorityRepository({
    db: { select: () => query } as never,
    subjectFactsPublisher: { publish },
  });

  const result = await authority.resolve(subjectIdentifier);

  expect(result).toEqual({ accountState: authorityRow ? "enabled" : "disabled", factsState: "not_current" });
  expect(publish).not.toHaveBeenCalled();
});
