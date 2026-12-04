import { describe, expect, test } from "bun:test";
import { ApiErrorCode } from "@iam/contracts";
import { BAD_REQUEST, CONFLICT, NOT_FOUND } from "@iam/contracts/http";
import * as Domain from "@iam/domain";
import * as Client from "@iam/domain/client";
import * as ClientDelegation from "@iam/domain/client-delegation";
import * as Employment from "@iam/domain/employment";
import * as Organization from "@iam/domain/organization";
import * as OrganizationResponsibility from "@iam/domain/organization-responsibility";
import * as Position from "@iam/domain/position";
import * as Role from "@iam/domain/role";
import * as User from "@iam/domain/user";
import { DomainBusinessError } from "../errors";

const root: Readonly<Record<string, unknown>> = Domain;
const knownCodes = Object.values<string>(ApiErrorCode);
const errorStatuses: readonly number[] = [BAD_REQUEST, NOT_FOUND, CONFLICT];

function isBusinessErrorConstructor(value: unknown): value is new (message?: string) => DomainBusinessError {
  return typeof value === "function" && value.prototype instanceof DomainBusinessError;
}

for (const [area, exports] of Object.entries({
  Client,
  ClientDelegation,
  Employment,
  Organization,
  OrganizationResponsibility,
  Position,
  Role,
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
