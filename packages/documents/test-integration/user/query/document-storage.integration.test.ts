import { expect, test } from "bun:test";
import { UserStatus, UserType } from "@iam/contracts";
import { userDocuments, users } from "@iam/db/schema";
import { useDrizzlePostgresTestHarness } from "@iam/db/testing";
import { publishUserDocument, userDocumentPublicationValues } from "@iam/documents/testing";
import { createInternalUserDocumentQueryRepository, createInternalUserDocumentQueryService } from "../../../src/user";
import { createUserDocumentQueryRepository } from "../../../src/user/query/user-document-query.repository";
import { createUserDocumentQueryService } from "../../../src/user/query/user-document-query.service";

const getHarness = useDrizzlePostgresTestHarness();
const subject = "5ee46272-9123-4ec3-9d8d-8a7a6ac7f888";
const document = {
  subjectIdentifier: subject,
  username: "alice",
  name: "Published Alice",
  mobile: null,
  wxId: null,
  userType: UserType.Formal,
  status: UserStatus.Pause,
  employments: [],
};
test("directory and narrow login read the same published canonical document", async () => {
  const harness = getHarness();
  await harness.db.insert(userDocuments).values(
    userDocumentPublicationValues({
      userId: 1,
      subjectIdentifier: subject,
      schemaVersion: 2,
      sourceVersion: "8",
      publishedAt: new Date(),
      document,
    }),
  );
  const detail = createInternalUserDocumentQueryService({
    documentRepository: createInternalUserDocumentQueryRepository(harness.db),
  });
  const narrow = createUserDocumentQueryService({ documentRepository: createUserDocumentQueryRepository(harness.db) });
  const result = await detail.getDetailByUsername("alice", "internal-only");
  const login = await narrow.getLoginProfileByUserId(1);
  expect(result).toEqual(document);
  expect(login).toEqual({ username: "alice", name: "Published Alice", mobile: null });
});

test("publishes a User Document from the current source facts", async () => {
  const { db } = getHarness();
  await db.insert(users).values({ id: 1, subjectIdentifier: subject, username: "alice", name: "Current Alice" });

  const published = await publishUserDocument(db, 1);
  const narrow = createUserDocumentQueryService({ documentRepository: createUserDocumentQueryRepository(db) });
  const login = await narrow.getLoginProfileByUserId(1);

  expect(published).toMatchObject({ userId: 1, subjectIdentifier: subject, sourceVersion: "1" });
  expect(login).toEqual({ username: "alice", name: "Current Alice", mobile: null });
});
