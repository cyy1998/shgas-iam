import { describe, expect, test } from "bun:test";
import * as Domain from "@backend/directory/domain";
import * as Client from "@backend/directory/domain/client";
import * as Organization from "@backend/directory/domain/organization";
import * as OrganizationResponsibility from "@backend/directory/domain/organization-responsibility";
import * as User from "@backend/directory/domain/user";
import { CommonErrorCode } from "@iam/contracts-core";
import { BAD_REQUEST, CONFLICT, NOT_FOUND } from "@iam/contracts-core/http";
import { DirectoryErrorCode } from "@iam/contracts-directory";
import { DomainBusinessError } from "../errors";

const root: Readonly<Record<string, unknown>> = Domain;
const knownCodes = Object.values<string>({ ...CommonErrorCode, ...DirectoryErrorCode });
const errorStatuses: readonly number[] = [BAD_REQUEST, NOT_FOUND, CONFLICT];

function isBusinessErrorConstructor(value: unknown): value is new (message?: string) => DomainBusinessError {
  return typeof value === "function" && value.prototype instanceof DomainBusinessError;
}

for (const [area, exports] of Object.entries({
  Client,
  Organization,
  OrganizationResponsibility,
  User,
})) {
  describe(area, () => {
    const errors = Object.entries<unknown>(exports).flatMap(([name, value]) =>
      isBusinessErrorConstructor(value) ? [{ name, ErrorClass: value }] : [],
    );

    test("exports domain business errors", () => {
      expect(errors.length).toBeGreaterThan(0);
    });

    test.each(errors)(
      "$name exposes a business error with an API code and client error status",
      ({ name, ErrorClass }) => {
        const error = ErrorClass.length === 0 ? new ErrorClass() : new ErrorClass("Invalid domain input");

        expect(root[name]).toBe(ErrorClass);
        expect(error).toBeInstanceOf(DomainBusinessError);
        expect(error.name).toBe(name);
        expect(error.message.trim()).not.toBe("");
        expect(knownCodes).toContain(error.code);
        expect(errorStatuses).toContain(error.httpStatus);
      },
    );
  });
}
