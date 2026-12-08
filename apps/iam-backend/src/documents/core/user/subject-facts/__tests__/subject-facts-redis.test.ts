import { expect, mock, test } from "bun:test";
import { factsRecord } from "../../__tests__/document-fixture";
import { createSubjectFactsRedisCache } from "../subject-facts-redis";

test("writes Subject Facts with the configured Redis expiration", async () => {
  const setex = mock(async (_key: string, _seconds: number, _value: string) => "OK");
  const cache = createSubjectFactsRedisCache({ setex, get: async () => null, del: async () => 0 }, undefined, 8);
  const record = factsRecord();
  await cache.write(record);

  expect(setex).toHaveBeenCalledWith(
    `user-document:subject-facts:v2:${record.subjectIdentifier}`,
    8,
    JSON.stringify(record),
  );
});
